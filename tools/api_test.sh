#!/usr/bin/env bash
# End-to-end API test against a dev instance (config.php with 'dev' => true). Usage: api_test.sh http://127.0.0.1:8765
set -u
B=${1:-http://127.0.0.1:8765}
J=$(mktemp -d); trap 'rm -rf "$J"' EXIT
PASS=0; FAIL=0
ok()   { PASS=$((PASS+1)); echo "  ok   $1"; }
bad()  { FAIL=$((FAIL+1)); echo "  FAIL $1 :: $2"; }
# req METHOD PATH [JSON] [extra curl args...] -> sets CODE and BODY
# Uses curl, or tools/http.php when HUB_HTTP=php (hosts that block the curl binary).
req() { local m=$1 p=$2 d=${3:-}; shift 3 2>/dev/null || shift $#
  local hdr=(-H "Origin: $B"); local ct=()
  [ -n "$d" ] && ct=(-H 'Content-Type: application/json')
  # caller headers come last so they can override Origin / Content-Type
  if [ "${HUB_HTTP:-curl}" = php ]; then
    CODE=$(${PHP:-php} "$(dirname "$0")/http.php" "$m" "$B/api$p" "$J/body" "$J/cj" "$d" "${hdr[@]}" "${ct[@]}" "$@")
  else
    local args=(-s -o "$J/body" -w '%{http_code}' -X "$m" -b "$J/cj" -c "$J/cj" "${hdr[@]}" "${ct[@]}")
    [ -n "$d" ] && args+=(--data "$d")
    CODE=$(curl "${args[@]}" "$@" "$B/api$p")
  fi
  BODY=$(cat "$J/body" 2>/dev/null); }
jget() { python3 -I -c 2>/dev/null 'import json,sys; d=json.load(sys.stdin); 
for k in sys.argv[1].split("."): d=d[int(k)] if isinstance(d,list) else d.get(k)
print("" if d is None else (json.dumps(d) if isinstance(d,(dict,list,bool)) else d))' "$1" <<<"$BODY"; }
expect() { if [ "$CODE" = "$1" ]; then ok "$2"; else bad "$2" "got $CODE $BODY"; fi; }

echo "== auth"
req GET /session; expect 200 "session endpoint"; [ "$(jget authenticated)" = false ] && ok "anon not authenticated" || bad "anon" "$BODY"
req GET /pins; expect 401 "pins require login"
req POST /login '{"login":"tester","password":"wrong-password-xx"}'; expect 401 "wrong password rejected"
req POST /login 'login=tester' -H 'Content-Type: application/x-www-form-urlencoded'; [ "$CODE" = 415 ] || [ "$CODE" = 400 ] && ok "form post refused ($CODE)" || bad "form post" "$CODE"
req POST /login '{"login":"tester","password":"correct horse battery"}' ; expect 200 "login"
CSRF=$(jget csrf)
req GET /session; [ "$(jget authenticated)" = true ] && ok "session cookie works" || bad "session" "$BODY"

echo "== accounts"
req POST /accounts '{"display_name":"Personal","color":"#d97757"}'; expect 403 "mutation without CSRF refused"
req POST /accounts '{"display_name":"Personal","color":"#d97757"}' -H "X-CSRF-Token: $CSRF" -H 'Origin: https://evil.example'; expect 403 "cross-origin refused"
req POST /accounts '{"display_name":"Personal","color":"#d97757"}' -H "X-CSRF-Token: $CSRF"; expect 201 "create account A"; A=$(jget account.id)
req POST /accounts '{"display_name":"Work","color":"#4f7cff"}' -H "X-CSRF-Token: $CSRF"; expect 201 "create account B"; Bid=$(jget account.id)
req POST /accounts '{"display_name":"X","color":"red"}' -H "X-CSRF-Token: $CSRF"; expect 400 "bad color refused"
req PATCH /accounts/$A '{"display_name":"  Home <b>  "}' -H "X-CSRF-Token: $CSRF"; expect 200 "rename"; [ "$(jget account.display_name)" = "Home <b>" ] && ok "name trimmed, stored verbatim (escaped on render)" || bad "rename" "$BODY"

echo "== pairing"
req POST /accounts/$A/pairing-code '{}' -H "X-CSRF-Token: $CSRF"; expect 200 "pairing code A"; CA=$(jget code)
req POST /accounts/$Bid/pairing-code '{}' -H "X-CSRF-Token: $CSRF"; expect 200 "pairing code B"; CB=$(jget code)
req POST /installations/pair '{"code":"ZZZZ-ZZZZ"}'; expect 400 "wrong code refused"
req POST /installations/pair "{\"code\":\"$(echo $CA | tr 'A-Z' 'a-z')\",\"label\":\"Mac A\",\"ext_version\":\"0.1.0\"}"; expect 201 "pair A (case-insensitive)"; TA=$(jget token)
req POST /installations/pair "{\"code\":\"$CA\"}"; expect 400 "code is single use"
req POST /installations/pair "{\"code\":\"$CB\",\"label\":\"Mac B\"}"; expect 201 "pair B"; TB=$(jget token); IB=$(jget installation_id)
HA=(-H "X-HUB-Token: $TA"); HB=(-H "X-HUB-Token: $TB")

echo "== sync"
U1=11111111-1111-4111-8111-111111111111; U2=22222222-2222-4222-8222-222222222222; U3=33333333-3333-4333-8333-333333333333
req POST /sync "{\"complete\":true,\"items\":[{\"kind\":\"chat\",\"id\":\"$U1\",\"title\":\"First <script>x</script>\"},{\"kind\":\"code\",\"id\":\"chan_01GEpV53wYa2ZXQk8LFbYhRK\",\"title\":\"Code proj\"}]}"; expect 401 "sync needs token"
req POST /sync "{\"complete\":true,\"items\":[{\"kind\":\"chat\",\"id\":\"$U1\",\"title\":\"First <script>x</script>\"},{\"kind\":\"code\",\"id\":\"chan_01GEpV53wYa2ZXQk8LFbYhRK\",\"title\":\"Code proj\"}]}" "${HA[@]}"; expect 200 "snapshot A"; [ "$(jget added)" = 2 ] && ok "2 added" || bad "added" "$BODY"
req POST /sync "{\"complete\":true,\"items\":[{\"kind\":\"chat\",\"id\":\"$U3\",\"title\":\"Work pin\"}]}" "${HB[@]}"; expect 200 "snapshot B"
req POST /sync "{\"complete\":true,\"items\":[{\"kind\":\"chat\",\"id\":\"../../evil\",\"title\":\"x\"}]}" "${HA[@]}"; expect 400 "bad id refused"
req POST /sync "{\"complete\":true,\"items\":[{\"kind\":\"chat\",\"id\":\"$U1\",\"title\":\"x\",\"url\":\"https://evil.example\"}]}" "${HA[@]}"; expect 200 "client url ignored"
req GET /pins; U=$(jget pins.0.url); [ "$U" = "https://claude.ai/chat/$U1" ] && ok "url rebuilt server-side" || bad "url" "$U"
req POST /sync "{\"complete\":true,\"items\":[{\"kind\":\"chat\",\"id\":\"$U1\",\"title\":\"First\"},{\"kind\":\"code\",\"id\":\"chan_01GEpV53wYa2ZXQk8LFbYhRK\",\"title\":\"Code proj\"}]}" "${HA[@]}"; expect 200 "restore A"
req POST /sync '{"complete":false,"items":[]}' "${HA[@]}"; expect 400 "incomplete snapshot refused"
req POST /sync '{"complete":true,"items":[]}' "${HA[@]}"; expect 400 "unconfirmed empty refused"
req POST /sync '{"ok":false,"reason":"pinned-collapsed"}' "${HA[@]}"; expect 200 "failure report"
req GET /pins; N=$(python3 -I -c 'import json,sys; d=json.load(sys.stdin); print(sum(1 for p in d["pins"] if p["account_id"]=='$A'))' <<<"$BODY")
[ "$N" = 2 ] && ok "failed extraction kept A's pins" || bad "retain" "$N"
W=$(python3 -I -c 'import json,sys; d=json.load(sys.stdin); print([a for a in d["accounts"] if a["id"]=='$A'][0]["last_warning"])' <<<"$BODY"); [ "$W" = pinned-collapsed ] && ok "warning surfaced" || bad "warning" "$W"
req POST /sync "{\"complete\":true,\"items\":[{\"kind\":\"chat\",\"id\":\"$U2\",\"title\":\"New\"},{\"kind\":\"chat\",\"id\":\"$U1\",\"title\":\"First renamed\"}]}" "${HA[@]}"; expect 200 "reconcile"
[ "$(jget added)/$(jget removed)/$(jget changed)" = 1/1/1 ] && ok "added 1, removed 1, changed 1" || bad "reconcile" "$BODY"
req GET /pins; N=$(python3 -I -c 'import json,sys; d=json.load(sys.stdin); print(sum(1 for p in d["pins"] if p["account_id"]=='$Bid'))' <<<"$BODY")
[ "$N" = 1 ] && ok "A's sync didn't touch B" || bad "isolation" "$N"
O=$(python3 -I -c 'import json,sys; d=json.load(sys.stdin); print(",".join(p["title"] for p in d["pins"] if p["account_id"]=='$A'))' <<<"$BODY"); [ "$O" = "New,First renamed" ] && ok "pin order preserved" || bad "order" "$O"

req POST /sync '{"complete":true,"items":[],"empty_confirmed":true}' "${HB[@]}"; expect 200 "confirmed empty snapshot (unpin all) accepted"
[ "$(jget removed)" = 1 ] && ok "B emptied" || bad "empty" "$BODY"
req POST /sync "{\"complete\":true,\"items\":[{\"kind\":\"chat\",\"id\":\"$U3\",\"title\":\"Work pin\"}]}" "${HB[@]}"; expect 200 "B restored"
S1=session_01AbCdEfGhIjKlMnOpQrStUv
req POST /sync "{\"complete\":true,\"scope\":\"code\",\"items\":[{\"kind\":\"session\",\"id\":\"$S1\",\"title\":\"Code session\"},{\"kind\":\"chat\",\"id\":\"$U1\",\"title\":\"First renamed\"}]}" "${HA[@]}"; expect 200 "code-sidebar snapshot with a Code session"
req GET /pins; T=$(python3 -I -c 'import json,sys; d=json.load(sys.stdin); print("|".join(p["kind"]+":"+p["title"] for p in d["pins"] if p["account_id"]=='$A'))' <<<"$BODY")
[ "$T" = "session:Code session|chat:New|chat:First renamed" ] && ok "scopes merged, shared pin listed once, sessions first then main order" || bad "merge" "$T"
U=$(python3 -I -c 'import json,sys; d=json.load(sys.stdin); print([p["url"] for p in d["pins"] if p["kind"]=="session"][0])' <<<"$BODY"); [ "$U" = "https://claude.ai/code/$S1" ] && ok "session url" || bad "session url" "$U"
req POST /sync "{\"complete\":true,\"items\":[{\"kind\":\"chat\",\"id\":\"$U2\",\"title\":\"New\"},{\"kind\":\"chat\",\"id\":\"$U1\",\"title\":\"First renamed\"}]}" "${HA[@]}"; expect 200 "main snapshot again"
[ "$(jget removed)" = 0 ] && ok "main snapshot doesn't remove Code-sidebar pins" || bad "scope isolation" "$BODY"
req POST /sync '{"complete":true,"scope":"bogus","items":[]}' "${HA[@]}"; expect 400 "bad scope refused"
req POST /sync "{\"complete\":true,\"scope\":\"code\",\"items\":[{\"kind\":\"chat\",\"id\":\"$U1\",\"title\":\"First renamed\"}]}" "${HA[@]}"; [ "$(jget removed)" = 1 ] && ok "unpinned session removed from code scope" || bad "code reconcile" "$BODY"
echo "== all projects and Code sessions"
S2=session_02AbCdEfGhIjKlMnOpQrStUv; S3=session_03AbCdEfGhIjKlMnOpQrStUv; S4=session_04AbCdEfGhIjKlMnOpQrStUv
P1=chan_01ProjAbCdEfGhIjKlMnOp; P2=11111111-2222-4333-8444-555555555555
req POST /sync "{\"complete\":true,\"scope\":\"projects\",\"items\":[{\"kind\":\"code\",\"id\":\"$P1\",\"title\":\"Code project\"},{\"kind\":\"project\",\"id\":\"$P2\",\"title\":\"Chat project\"}]}" "${HA[@]}"; expect 200 "projects snapshot"
req POST /sync "{\"complete\":true,\"scope\":\"projects\",\"items\":[{\"kind\":\"code\",\"id\":\"$P1\",\"title\":\"Code project\"}]}" "${HA[@]}"; [ "$(jget removed)" = 1 ] && ok "projects list is replaced (deleted project removed)" || bad "projects reconcile" "$BODY"
req POST /sync "{\"complete\":true,\"scope\":\"recent\",\"items\":[{\"kind\":\"session\",\"id\":\"$S2\",\"title\":\"Two\"},{\"kind\":\"session\",\"id\":\"$S3\",\"title\":\"Three\"}]}" "${HA[@]}"; expect 200 "recent sessions snapshot"
req POST /sync "{\"complete\":true,\"scope\":\"recent\",\"items\":[{\"kind\":\"session\",\"id\":\"$S4\",\"title\":\"Four\"},{\"kind\":\"session\",\"id\":\"$S2\",\"title\":\"Two\"}]}" "${HA[@]}"; [ "$(jget removed)" = 0 ] && ok "sessions that leave Recents are kept" || bad "recent additive" "$BODY"
req POST /sync '{"complete":true,"scope":"recent","items":[]}' "${HA[@]}"; expect 200 "empty Recents is a no-op"
req GET /pins; T=$(python3 -I -c 'import json,sys; d=json.load(sys.stdin); print("|".join(p["kind"]+":"+p["title"] for p in d["pins"] if p["account_id"]=='$A'))' <<<"$BODY")
[ "$T" = "session:Four|session:Two|session:Three|code:Code project|chat:New|chat:First renamed" ] && ok "sessions (newest first), projects, then pinned chats" || bad "grouped order" "$T"
echo "== navigation"
req POST /navigation "{\"account_id\":$A,\"conversation_id\":\"chat:$U3\"}" -H "X-CSRF-Token: $CSRF"; expect 404 "can't navigate to another account's pin"
req POST /navigation "{\"account_id\":$A,\"conversation_id\":\"chat:$U1\"}" -H "X-CSRF-Token: $CSRF"; expect 201 "nav request"; NID=$(jget id)
req POST /navigation "{\"account_id\":$A,\"conversation_id\":\"chat:$U1\"}" -H "X-CSRF-Token: $CSRF"; [ "$(jget id)" = "$NID" ] && ok "double click deduplicated" || bad "dedupe" "$BODY"
req GET /navigation/pending '' "${HB[@]}"; [ "$(jget requests)" = "[]" ] && ok "B can't see A's request" || bad "B pending" "$BODY"
[ "$(jget hot)" = true ] && ok "hot while dashboard active" || bad "hot" "$BODY"
req GET /navigation/pending '' "${HA[@]}"; [ "$(jget requests.0.id)" = "$NID" ] && ok "A claims its request" || bad "A pending" "$BODY"
req GET /navigation/pending '' "${HA[@]}"; [ "$(jget requests)" = "[]" ] && ok "claimed once (no replay)" || bad "replay" "$BODY"
req POST /navigation/$NID/ack '{"status":"opened"}' "${HB[@]}"; expect 404 "B can't ack A's request"
req GET /navigation/$NID; [ "$(jget status)" = claimed ] && ok "status claimed" || bad "status" "$BODY"
req POST /navigation/$NID/ack '{"status":"opened"}' "${HA[@]}"; expect 200 "ack"
req GET /navigation/$NID; [ "$(jget status)" = opened ] && ok "status opened" || bad "status" "$BODY"

echo "== sync request / revocation"
req POST /accounts/$Bid/sync-request '{}' -H "X-CSRF-Token: $CSRF"; expect 200 "sync request"
req GET /navigation/pending '' "${HB[@]}"; [ "$(jget sync_requested)" = true ] && ok "extension sees sync request" || bad "sync req" "$BODY"
req DELETE /installations/$IB '' -H "X-CSRF-Token: $CSRF"; expect 200 "revoke B"
req POST /sync '{"ok":false,"reason":"x"}' "${HB[@]}"; expect 401 "revoked token refused"
req DELETE /accounts/$Bid '' -H "X-CSRF-Token: $CSRF"; expect 200 "delete account B"
req GET /pins; [ "$(python3 -I -c 'import json,sys; print(len(json.load(sys.stdin)["accounts"]))' <<<"$BODY")" = 1 ] && ok "B and its pins gone" || bad "delete" "$BODY"

echo "== logout / rate limit"
req POST /logout '{}' -H "X-CSRF-Token: $CSRF"; expect 200 "logout"
req GET /pins; expect 401 "session gone"
for i in $(seq 1 10); do req POST /login '{"login":"tester","password":"nope-nope-nope"}'; done
[ "$CODE" = 429 ] && ok "login rate limited" || bad "rate limit" "$CODE"

echo; echo "passed $PASS, failed $FAIL"; [ $FAIL = 0 ]
