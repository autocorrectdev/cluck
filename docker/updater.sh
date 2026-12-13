#!/bin/sh
# Runs in the "updater" compose service. Two jobs:
#
# 1. When the app asks for an update (data/update-request.json, written
#    while "Update automatically" is on), it pulls the checkout the stack
#    was started from and rebuilds the app.
#
# 2. Cluck updates (Admin > Cluck updates): when a superadmin sends a
#    shell script, the app saves it under /data/cluck-updates/ and writes
#    /data/cluck-script-request.json. The script runs HERE, in /repo (the
#    host checkout), never inside the app container — the app only has a
#    copy of the code. Its output goes to /data/cluck-updates/<id>.log and
#    its result to <id>.status.json, which the panel reads back. Only a
#    script that exits 0 gets the rebuild afterwards. Scripts are
#    trusted-superadmin-only by design: this is shell on the host.
set -u
apk add --no-cache git bash >/dev/null
git config --global --add safe.directory /repo
project=$(docker inspect -f '{{ index .Config.Labels "com.docker.compose.project" }}' "$(hostname)")
rebuild() {
	docker compose -p "$project" --project-directory /repo up -d --build app
}
while :; do
	if [ -f /data/update-request.json ]; then
		echo "update requested: $(cat /data/update-request.json)"
		rm -f /data/update-request.json
		if git -C /repo pull --ff-only; then
			rebuild && echo "updated to $(git -C /repo rev-parse --short HEAD)"
		else
			echo "git pull failed; the app stays as it is"
		fi
	fi
	if [ -f /data/cluck-script-request.json ]; then
		request=$(cat /data/cluck-script-request.json)
		rm -f /data/cluck-script-request.json
		id=$(printf '%s' "$request" | sed -n 's/.*"id": *"\([^"]*\)".*/\1/p')
		file=$(printf '%s' "$request" | sed -n 's/.*"file": *"\([^"]*\)".*/\1/p')
		by=$(printf '%s' "$request" | sed -n 's/.*"by": *"\([^"]*\)".*/\1/p')
		dir=/data/cluck-updates
		log="$dir/$id.log"
		status="$dir/$id.status.json"
		mkdir -p "$dir"
		started=$(date -u +%Y-%m-%dT%H:%M:%SZ)
		printf '{"id":"%s","file":"%s","by":"%s","state":"running","exit_code":null,"started_at":"%s","finished_at":null,"head":null}\n' "$id" "$file" "$by" "$started" > "$status"
		echo "cluck script $file (sent by $by): running in /repo"
		if [ -f "$dir/$file" ]; then
			runner=sh
			command -v bash >/dev/null 2>&1 && runner=bash
			(cd /repo && "$runner" "$dir/$file") > "$log" 2>&1
			code=$?
		else
			echo "the script file $file is missing" > "$log"
			code=1
		fi
		finished=$(date -u +%Y-%m-%dT%H:%M:%SZ)
		if [ "$code" -eq 0 ]; then
			echo "cluck script $file finished ok; rebuilding the app" >> "$log"
			if rebuild >> "$log" 2>&1; then
				state=done
			else
				state=failed
				code=1
				echo "the rebuild failed" >> "$log"
			fi
		else
			state=failed
			echo "cluck script $file failed with exit $code; the app was not rebuilt" >> "$log"
		fi
		head=$(git -C /repo rev-parse --short HEAD 2>/dev/null || echo "")
		printf '{"id":"%s","file":"%s","by":"%s","state":"%s","exit_code":%s,"started_at":"%s","finished_at":"%s","head":"%s"}\n' "$id" "$file" "$by" "$state" "$code" "$started" "$finished" "$head" > "$status"
		echo "cluck script $file: $state (exit $code)"
	fi
	sleep "${UPDATER_EVERY:-60}"
done
