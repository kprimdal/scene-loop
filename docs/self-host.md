# Run scene-loop on your own server

For people who want scene-loop somewhere other than their own machine: a VPS, a box at home, a
server at work. Nobody hosts it for you, and we don't either. On your own Mac or PC you don't
need any of this: `node server.mjs ~/videos` listens on localhost with no login.

## The image

```
docker build -t scene-loop .
```

Debian slim with Node 22, Debian's Chromium, ffmpeg, git and fonts, and the app in `/app`.
Debian's Chromium rather than Google Chrome because Google ships no Linux build for arm64.
`CHROME_PATH` points at it; set it to use another browser. The image runs Chromium with
`--no-sandbox` (through `CHROME_FLAGS`): its sandbox needs user namespaces, which Docker's default
seccomp profile blocks. The browser only loads the projects' own scenes, as the unprivileged node
user. If you run the container with a seccomp profile that allows user namespaces, set
`CHROME_FLAGS=` to get the sandbox back.

Measured 2026-10-01 on an M-series Mac (arm64, Docker Desktop 28) with the base image already
pulled, when the image still fetched HyperFrames (215 MB, since removed): about 60 seconds from
scratch, 540 MB compressed, about 1.45 GB unpacked. Chromium, ffmpeg and fonts are most of it.

Scenes written for the old GSAP contract load GSAP from jsDelivr at render time; CSS scenes need
no network.

## Run it

`docker-compose.yml` is the example. Next to it, a `.env`:

```
SCENE_LOOP_PASSWORD=a long password
SCENE_LOOP_SECRET=<openssl rand -hex 32>
SCENE_LOOP_TOKEN=<openssl rand -hex 32>
SCENE_LOOP_URL=https://video.example.com
```

```
mkdir projects && docker compose up -d --build
```

The container runs as the `node` user (uid 1000). On Linux, `chown 1000:1000 projects` first.
Without compose:

```
docker run -d --name scene-loop --shm-size 1g -p 127.0.0.1:4300:4300 -v $PWD/projects:/projects \
  --env-file .env scene-loop
```

## Login

The container listens on `0.0.0.0`, and scene-loop refuses to start on anything but loopback
without a login. Outside Docker it's the same: `--host 0.0.0.0` needs people on the list or
`SCENE_LOOP_PASSWORD`. `--no-login` overrides that, for a container you only publish on 127.0.0.1
and use alone, as long as nobody with an email is on the people list.

### People

Everyone who may use the server is on its people list, `<projects root>/.people.json` (mode
0600, next to the projects; back it up with them). Nobody edits it by hand: the first owner comes
from the command line, everyone else from the People page.

```
node server.mjs ~/videos --invite-owner you@example.com You --url https://video.example.com
docker compose exec scene-loop node server.mjs /projects --invite-owner you@example.com You
```

That prints a one-time link, valid for seven days. Open it, choose a password (12 characters or
more), add the key it shows to an authenticator app (1Password, Google Authenticator, Apple
Passwords) and type the app's code. From then on you log in with email, password and a fresh
code. Run it as the user the server runs as, so the file stays theirs; a running server picks the
change up within seconds.

On **People** (`/people`, owners only) you add someone with a name, an email, a role and the
projects they may see. The page shows their invite link; send it yourself, scene-loop sends no
email. They open it, choose a password, and land on their project. From the same page: a new
link (a forgotten password, or a new authenticator for an owner), other projects, owner or
commenter, log out everywhere, unlock after too many wrong passwords, agent tokens, remove.
Removing someone, or taking a project away, ends their sessions and live updates at once.
**Account** (`/account`) is everyone's own page: change the password, log out everywhere, and
for owners their agent tokens.

| Role | What they reach |
| --- | --- |
| owner | Every project, People, the page's agent tools, renders, restores, deletes, instructions, `/mcp` with their own tokens or the OAuth flow. Logs in with an authenticator code. |
| commenter | Only the projects they were given: the overview, the player, the script read-only, the versions, and their own comments (add, and remove their own). No `/mcp`, no agent tools, renders, restores, deletes or instructions. |

Comments carry `by` (the name) and `byId` (the person), so the chat sees who wrote each one in
`get_pending_comments`. An agent that comes in with a person's token or OAuth login has its writes
labelled with the name (`claude (Anna)` on the version, in the activity log and the history).

Sessions last 30 days, 7 for owners; logging out ends the session on the server, not only in
the browser. The pages, People and Account take a browser session and nothing else: an agent's
bearer token works on `/mcp` only. A wrong password counts against the address (30 an hour),
against the email from that address (5 in 15 minutes) and against the email (20 lock it for an
hour, then two, four and so on, until an owner unlocks it). A lock slows every try and keeps a
commenter out, but an owner's right password and code still get in, so nobody can lock the
owners out; a locked account answers exactly like an unknown one. Behind a proxy on the same
machine every request comes from 127.0.0.1, so tell scene-loop which header carries the real
address (`SCENE_LOOP_TRUST_PROXY`); it warns once in the log when a proxy is there and the
setting is not. Writes must come from scene-loop's own page (its `Origin`, or a browser's
`Sec-Fetch-Site: same-origin`), with or without a login.

The people file never goes into a video's version history, and the server never serves it or a
`.history` folder. A commenter gets no dot folder but the builds, stills and comment stills the
page shows them.

| Setting | What it does |
| --- | --- |
| `SCENE_LOOP_SECRET` | Signs sessions, client ids, codes and tokens. Without it, the people file holds one of its own, so a restart keeps everyone logged in. |
| `SCENE_LOOP_URL` or `--url` | The public URL, used in invite links and the OAuth metadata. Without it, scene-loop works it out from `X-Forwarded-Proto`, `X-Forwarded-Host` and `Host`. |
| `SCENE_LOOP_TRUST_PROXY` | `cloudflare` (the address in `CF-Connecting-IP`, for cloudflared) or `x-forwarded-for` (its last entry, for nginx or Caddy). Only read for requests that come from loopback. |
| `SCENE_LOOP_TOKEN` | A fixed bearer token for `/mcp` with an owner's reach and no name, for a machine (`--header "Authorization: Bearer …"`). Optional. With `--no-login` and nobody on the list it is the only check: the page stays open, `/mcp` wants the token. That is the setting for a private network such as a tailnet. |
| `SCENE_LOOP_UPLOAD_MAX_MB` | The largest upload into a video's `assets/` (Upload files, `create_upload_link`), default 1024. A proxy in front has its own cap (nginx `client_max_body_size`). `SCENE_LOOP_UPLOAD_MAX_UNZIPPED_MB` (default 2048) and `SCENE_LOOP_UPLOAD_MAX_FILES` (default 5000) bound what a zip unpacks to; `SCENE_LOOP_UPLOAD_TMP` is where the body waits while it is checked (default the system temp folder). |
| `SCENE_LOOP_PASSWORD` or `--password` | The older shared login, an owner without a name. It works until the first owner has finished their invite, and then no more. Leave the email empty on the login page. |

Older settings move into the people file once, on the first start without one:
`SCENE_LOOP_TOKENS` (`Name=token`) become owners holding those tokens, `SCENE_LOOP_SHARE_PEOPLE`
(`email=Name`) commenters on `SCENE_LOOP_SHARE_PROJECTS`; the same name in both is one owner with
the email. Nobody gets a password that way: send each a link from People. After that the old
settings are ignored, with a warning, and `SCENE_LOOP_SHARE_PORT` opens nothing.

Without people, a proxy on the same machine makes scene-loop listen on 127.0.0.1 but be reachable
from outside. It then refuses any request that carries `X-Forwarded-For`, `Forwarded`,
`X-Real-IP` or `CF-Connecting-IP`, unless `--no-login` or a token is set.

### Transcription with Azure AI Speech

After a recording session the chat needs each take's words with their times. By default the chat
transcribes the audio itself (ElevenLabs Scribe) and passes the JSON to `set_narration_words`. A
chat without a key or without network can't, so the server can do it: `transcribe_narration`
sends the narration audio to Azure AI Speech (fast transcription) and stores the words the same
way. The audio goes to your own Azure resource and nowhere else.

| Setting | What it does |
| --- | --- |
| `SCENE_LOOP_AZURE_SPEECH_ENDPOINT` | Turns it on. The Speech resource's own endpoint, `https://<resource>.cognitiveservices.azure.com` (a custom subdomain: a token is not accepted on the regional endpoint). |
| `SCENE_LOOP_AZURE_SPEECH_LOCALE` | The language spoken, default `en-US`. Several, comma separated, let the service pick per file. The chat can pass `locale` per call. |
| `AZURE_CLIENT_ID` or `SCENE_LOOP_AZURE_SPEECH_CLIENT_ID` | The client id of the user-assigned managed identity to sign in with. Leave out for a system-assigned one. |
| `SCENE_LOOP_AZURE_SPEECH_KEY` | Only outside Azure, where there is no managed identity: the resource's key. |

In Azure (Container Apps, App Service) the server signs in with its managed identity and holds no
key. Give that identity the **Cognitive Services User** role on the Speech resource:

```bash
az role assignment create --assignee <identity principal id> --role "Cognitive Services User" \
  --scope $(az cognitiveservices account show -g <rg> -n <speech resource> --query id -o tsv)
```

Each scene's names and acronyms (capitalised words inside a sentence, words such as UNESCO) are
sent as a phrase list, so the service spells them as the script does. It can still mishear a
name, and like most services it may leave out "uh" and "um", so a filler sound is found from the
audio's level instead (a voiced hum no word covers). The reviewer proofreads the adopted script in
the Script view, as with Scribe.

### Sign-in with Microsoft Entra ID

Inside an organisation that has Microsoft 365, people can sign in with their work account
instead of a password and an authenticator. Entra then handles the password, MFA and
conditional access, and leaving the company ends access with the account. scene-loop stays the
OAuth server that the chat talks to: Entra has no dynamic client registration, so a chat can't
connect to Entra directly. On `/authorize`, scene-loop sends the person to Microsoft, and after
the sign-in it gives the chat its own code.

| Setting | What it does |
| --- | --- |
| `SCENE_LOOP_ENTRA_TENANT` | The organisation's tenant id (a GUID). One tenant only: `common` and `organizations` are refused. |
| `SCENE_LOOP_ENTRA_CLIENT_ID` | The Application (client) id of the app registration. |
| `SCENE_LOOP_ENTRA_CLIENT_SECRET` | A client secret of that app. |
| `SCENE_LOOP_ENTRA_OWNERS` | `email=Name,email=Name`: owners that are added at every start when they are not on the list. This is how the first owner gets in without a shell. To take one out, remove them here too. |
| `SCENE_LOOP_OAUTH_REDIRECTS` | Optional, and not only for Entra. The redirect URIs that a chat client may register, comma separated, for example `https://claude.ai/api/mcp/auth_callback,https://claude.com/api/mcp/auth_callback`. Loopback (`http://localhost`, `127.0.0.1`) always works, for Claude Code and `mcp-remote`. Without the setting, any https redirect works. |

The app registration: single tenant, a Web redirect URI `<SCENE_LOOP_URL>/login/entra/callback`,
delegated permissions `openid`, `profile` and `email`, and a client secret. Set `SCENE_LOOP_URL`:
the redirect URI comes from it.

With Entra on:

- The login page has one button, "Sign in with Microsoft". Passwords, authenticator codes,
  invite links and `SCENE_LOOP_PASSWORD` are off.
- The people list still decides who gets in, and as what. An owner adds someone on People with
  their work email. At their first sign-in, scene-loop matches the email (the `email` or
  `preferred_username` claim) and binds the person to the Entra account's object id. After
  that, only that account gets in as them. A changed email on People removes the binding.
  Someone who is not on the list gets "not on this scene-loop's list".
  Guest (B2B) accounts are never matched by email: their email claims come from another tenant
  and prove nothing. Sessions and chat tokens from before Entra was turned on stop working.
- Only owners connect a chat. On `/authorize`, an owner who is not signed in clicks "Sign in with
  Microsoft and allow", signs in, and goes straight back to the chat.
- A browser session or a chat connection made from a Microsoft sign-in ends 30 days after that
  sign-in at the latest, however often its refresh token is used. So someone who is disabled in
  Entra but still on the list is out within 30 days. Removing them on People ends it at once.
- Agent tokens on People and Account still work, as a fallback for a client that cannot run
  OAuth. They do not depend on Entra: revoke them when someone leaves.
- The ID token is checked with no extra library: RS256 signature against Entra's published
  keys, issuer, audience, tenant, expiry and a nonce. The PKCE verifier and the nonce come from
  a random value in a 10-minute cookie, so a sign-in only finishes in the browser that started
  it.

### Behind an MCP gateway

An organisation that runs its own MCP gateway (one connector, one domain to allow, its own sign-in
and roles) can offer scene-loop's tools through it. The gateway signs the person in, and on each
call to scene-loop's `/mcp` it sends `Authorization: Bearer <assertion>`: a compact JWS, HS256,
under a key only the two hold.

| Setting | What it does |
| --- | --- |
| `SCENE_LOOP_GATEWAY_KEY` | Turns it on. The shared key: unpadded base64url, 43 characters or more (`openssl rand -base64 32 \| tr '+/' '-_' \| tr -d '='`). The padded form (with `=` at the end) is refused. The HMAC key is the string's own UTF-8 bytes, not its decoded bytes. The server does not start with a shorter or malformed value. Unset, nothing changes. |
| `SCENE_LOOP_GATEWAY_ISSUER` | Required with the key: the `iss` the gateway puts in its assertions. An assertion from another issuer is refused, so the key alone does not decide which gateway it is. |

The assertion's header is `{"alg":"HS256","typ":"JWT"}`, and its claims are all required:

| Claim | Value |
| --- | --- |
| `iss` | The gateway's name. Must equal `SCENE_LOOP_GATEWAY_ISSUER`. |
| `aud` | scene-loop's own `/mcp` URL, exactly: `<SCENE_LOOP_URL>/mcp`. Set `SCENE_LOOP_URL`, or the check uses the address from the request's Host. |
| `sub` | The person's Entra object id (oid). |
| `email` | Their email. |
| `emails` | Optional: a list of every address the gateway's sign-in gave (the `email` and `preferred_username` claims of the ID token), the same addresses a Microsoft sign-in here considers. A mailbox address and a UPN can differ. Without it, `email` is the only address. |
| `name` | Their display name. Writes carry the name from the people list, not this one. |
| `iat`, `exp` | Seconds. `exp - iat` is 120 at most; with 30 s of clock leeway an assertion from the future or past its `exp` is refused. |
| `ub` | The public base the gateway serves upload links under, for example `https://gateway.example/scene-loop`. |

- The signature is checked first, in constant time, and only then is the header read: `alg` must
  be exactly `HS256`, so `none` and every other algorithm are refused.
- The person is found as at a Microsoft sign-in: the one bound to `sub`, or else the one with
  one of the addresses (`emails`, or `email` without it) who is not bound yet, who is bound to
  `sub` now. Addresses that match two different people match nobody. Only an owner gets agent
  access.
  Anyone else gets 401 with a JSON-RPC error the gateway can show ("… is not on scene-loop's
  people list as an owner"). A bad signature or bad claims get the usual 401 challenge.
- It works on `/mcp` only. An assertion on any other path is refused.
- `create_upload_link` hands out `<ub>/upload/<token>` for a call through the gateway (in the
  curl and PowerShell commands too), so the person's machine uploads through the gateway's
  domain. The gateway passes the body on to scene-loop's `/api/upload/<token>` unchanged. Direct
  calls keep scene-loop's own address.
- The gateway does not tell scene-loop whether its sign-in was a guest (B2B) account, so the
  gateway should not send a guest's email.

## Connect a chat

**Claude Code**, with the fixed token:

```
claude mcp add --transport http scene-loop https://video.example.com/mcp \
  --header "Authorization: Bearer $SCENE_LOOP_TOKEN"
```

Or leave the header out and let Claude Code run the OAuth flow, which opens the scene-loop login
in your browser. Not tried yet.

**claude.ai** (web, desktop, mobile): Settings, Connectors, Add custom connector, URL
`https://video.example.com/mcp`, no client id. claude.ai finds the login on its own, you enter
your email, password and code, press Allow, and you're back in the chat. Only owners can.
The connection lasts until you log out everywhere or are removed (access tokens last an hour and refresh for 30 days).
Walked with curl against the Docker image on 2026-10-01, the way claude.ai does it (its redirect
URI, dynamic registration, PKCE, `resource`); not yet with claude.ai itself, which needs a public
HTTPS hostname.

What scene-loop implements of the MCP authorization spec:

- `401` on `/mcp` with `WWW-Authenticate: Bearer resource_metadata=...`
- `/.well-known/oauth-protected-resource` (and `/mcp` after it): Protected Resource Metadata
- `/.well-known/oauth-authorization-server`: Authorization Server Metadata, scene-loop is its
  own authorization server
- client ID metadata documents (an https URL as `client_id`) and dynamic client registration at
  `/register`
- `/authorize` with PKCE S256 only, the `resource` parameter, `iss` in the redirect
- `/token` with `authorization_code` and `refresh_token`

There are no scopes: a token can use every tool on every project in this instance.

## A reverse proxy with TLS

scene-loop speaks plain HTTP. Put something with TLS in front; claude.ai only connects over
HTTPS.

**Caddy** (gets the certificate itself):

```
video.example.com {
    reverse_proxy 127.0.0.1:4300
}
```

**nginx**:

```
server {
    listen 443 ssl;
    server_name video.example.com;
    # ssl_certificate ... (certbot)
    client_max_body_size 1g;      # uploads into assets/ (SCENE_LOOP_UPLOAD_MAX_MB)
    location / {
        proxy_pass http://127.0.0.1:4300;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_http_version 1.1;
        proxy_buffering off;          # the page's live events (/api/events)
        proxy_read_timeout 1h;
    }
}
```

**Cloudflare Tunnel**, when the box has no public IP:

```
cloudflared tunnel create scene-loop
cloudflared tunnel route dns scene-loop video.example.com
# ~/.cloudflared/config.yml
#   tunnel: scene-loop
#   ingress:
#     - hostname: video.example.com
#       service: http://localhost:4300
#     - service: http_status:404
cloudflared tunnel run scene-loop
```

Set `SCENE_LOOP_URL=https://video.example.com` in all three cases, so invite links and the OAuth
metadata name the right address whatever the proxy sends, and `SCENE_LOOP_TRUST_PROXY`
(`cloudflare` for the tunnel, `x-forwarded-for` for nginx and Caddy) so the failed-login counters
see real addresses.

scene-loop's own login is meant to be the only lock on the hostname. Cloudflare Access in front
also works for the web UI, but it stops claude.ai, which can't pass Access's login, and every
person then has to be on two lists.
