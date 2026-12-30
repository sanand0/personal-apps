# Personal Apps. `just deploy` tests, then deploys to Graphene and Plutonium.

canonical := "https://plutonium.tail87dc61.ts.net:8443"
scratch := env("TMPDIR", "/tmp") / "personal-apps-dev"

# Refresh the shared browser-compatible Markdown converter after upstream changes.
sync-rich:
    cp ../chatgpt-to-markdown/scraper-format.js app/vendor/
    sed 's|from "acorn"|from "./acorn.esm.js"|' ../chatgpt-to-markdown/rich-to-markdown.js > app/vendor/rich-to-markdown.js
    cp ../chatgpt-to-markdown/node_modules/acorn/dist/acorn.mjs app/vendor/acorn.esm.js
    cp ../chatgpt-to-markdown/node_modules/acorn/LICENSE app/vendor/acorn.LICENSE

# Unit tests (Python + JS) and Python/JS parser parity on the real corpus
test:
    printf '%s\0' app/*.js home/*.js shared/*.js phone/*.js flows/*.js swipe/*.js todo/*.js | xargs -0 -n1 -P8 node --check
    uv run --python 3.13 -m unittest discover -s tests -v
    node --test tests/*.test.js
    node tests/parity.mjs ~/.local/share/ai-chat-viewer/www/index.json ~/Documents

# Local loopback server for development (http://127.0.0.1:8799/chats/), Graphene mirror as upstream
dev:
    mkdir -p {{scratch}}
    printf '{"host":"graphene-dev","dev":true,"port":8799,"cache":"%s/cache","db":"%s/state.sqlite","swipe":"%s/swipe","upstreams":[{"name":"graphene","url":"https://graphene.tail87dc61.ts.net:8443"}]}' "{{scratch}}" "{{scratch}}" "{{scratch}}" > {{scratch}}/config.json
    uv run acv.py serve --config {{scratch}}/config.json

# Graphene: config, inotify-triggered indexer (+ hourly backstop), Tailscale Serve of the ID-named mirror on :8443
graphene:
    mkdir -p ~/.config/ai-chat-viewer ~/.config/systemd/user
    test -f ~/.config/ai-chat-viewer/config.json || cp deploy/config.graphene.json ~/.config/ai-chat-viewer/config.json
    ln -sf "$PWD/deploy/ai-chat-viewer-index.service" "$PWD/deploy/ai-chat-viewer-index.timer" "$PWD/deploy/ai-chat-viewer-index.path" ~/.config/systemd/user/
    systemctl --user daemon-reload
    systemctl --user start ai-chat-viewer-index.service
    systemctl --user enable --now ai-chat-viewer-index.path ai-chat-viewer-index.timer
    systemctl --user restart ai-chat-viewer-index.timer
    # Serving a folder needs root once; the route then persists across reboots.
    tailscale serve status | grep -q "ai-chat-viewer/www" || sudo tailscale serve --bg --https=8443 "$HOME/.local/share/ai-chat-viewer/www"
    tailscale serve status

# Upload an isolated release and run Windows staging checks without changing production.
stage:
    ssh plutonium 'powershell -NoProfile -Command "Get-ChildItem C:/code -Directory -Filter personal-apps.stage-* | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue; if (Test-Path C:/code/personal-apps.new) { Move-Item C:/code/personal-apps.new (Join-Path C:/code (\"personal-apps.stage-\" + [guid]::NewGuid().ToString(\"N\"))) }; New-Item -ItemType Directory C:/code/personal-apps.new | Out-Null"'
    git ls-files -co --exclude-standard -z | tar --null -czf - -T - | ssh plutonium "C:\Windows\System32\tar.exe -xzf - -C C:\code\personal-apps.new"
    ssh plutonium 'powershell -NoProfile -ExecutionPolicy Bypass -File C:/code/personal-apps.new/deploy/plutonium.ps1 -Mode Stage'

# Stage, then install on Plutonium.
plutonium: stage install

# Install the staged release, backing up the live task, settings and SQLite DB. Refuses without a passing stage.
install:
    ssh plutonium 'powershell -NoProfile -ExecutionPolicy Bypass -File C:/code/personal-apps.new/deploy/plutonium.ps1 -Mode Install'

# Smoke test the canonical URL from this machine (must be on the tailnet)
# A just-restarted server answers 503 until it has loaded the chat index, so wait for that first.
smoke:
    curl -sf -o /dev/null --retry 20 --retry-delay 2 {{canonical}}/chats/api/index
    curl -sf {{canonical}}/chats/api/health | jaq -c '.hosts[] | {name, ok, count}'
    curl -sf -o /dev/null -w 'app %{http_code} %{size_download}B %{time_total}s\n' {{canonical}}/chats/
    curl -sf -o /dev/null -w 'index %{http_code} %{size_download}B (gzip) %{time_total}s\n' -H 'Accept-Encoding: gzip' {{canonical}}/chats/api/index
    curl -sf -o /dev/null -w 'todo %{http_code} %{size_download}B %{time_total}s\n' {{canonical}}/todo/api/state

# Test while Windows stages (staging never touches production), then deploy everywhere and smoke test.
deploy:
    #!/usr/bin/env bash
    set -uo pipefail
    log=$(mktemp)
    just stage > "$log" 2>&1 & stage=$!
    just test; tested=$?
    wait $stage; staged=$?
    if [ $staged -ne 0 ]; then cat "$log"; echo "Windows staging failed" >&2; fi
    [ $tested -eq 0 ] && [ $staged -eq 0 ] || exit 1
    tail -n1 "$log"; rm -f "$log"
    just graphene install smoke

# Browser end-to-end tests against a running server (default: canonical URL) via CDP on :9222
e2e url=canonical:
    ACV_MIRROR="$HOME/.local/share/ai-chat-viewer/www" node tests/e2e.mjs {{url}}

# TODO browser tests against a local server whose todo.file is a copy (never the real file)
todo-e2e url copy shots="/tmp/todo-shots":
    mkdir -p {{shots}}
    node tests/todo-e2e.mjs {{url}} {{copy}} {{shots}}
