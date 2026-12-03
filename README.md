# mcp-video-editing

MCP server pe Render (Node 20 sau mai nou + TS + Express) pentru editare/normalizare video + imagine via ffmpeg + sharp, cu surse
remote (URL) și persistență Supabase. Produce assets finale pentru mcp-social.

## De ce există

Sandbox-urile AI n-au internet și nu pot procesa clipuri din Higgsfield/Drive. Acest server rulează cu net + ffmpeg complet: descarcă din orice URL public, procesează, întoarce URL final gata de postat.

## Setup local

1. `cp .env.example .env` și completează SUPABASE_URL + SUPABASE_SERVICE_KEY.
2. Rulează `supabase/schema.sql` în SQL Editor din Supabase.
3. `npm install`
4. `npm run dev` (necesită ffmpeg local: `brew install ffmpeg` pe Mac).
5. Teste fără rețea, fără Supabase și fără ffmpeg: `npm run test:unit`.
6. Test cap-coadă pe un server pornit: `MCP_URL=http://localhost:10000 CRON_SECRET=... node test-client.mjs`. Creează un job real, deci nu-l rula pe producție fără motiv.

## Deploy Render

1. Push repo pe GitHub.
2. New > Blueprint > selectează repo (citește render.yaml).
3. Setează env secrets: SUPABASE_URL, SUPABASE_SERVICE_KEY, CRON_SECRET.
4. Deploy. Health check: `GET /health`. Răspunsul conține `version`, deci vezi dintr-un browser ce build e live.

Secretele stau doar în dashboard-ul Render (`sync: false` în render.yaml), niciodată în repo.

## Endpoint MCP

`POST /api/mcp`, JSON-RPC 2.0, un mesaj pe cerere, răspuns JSON (Streamable HTTP fără stream: `GET` și `DELETE` primesc 405).

Metode: `initialize`, `ping`, `tools/list`, `tools/call`, `server/discover`.

Versiuni de protocol:

- 2026-07-28, fără handshake: clientul trimite versiunea în `params._meta` pe fiecare cerere și poate chema `server/discover`.
- 2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05, cu `initialize`: serverul întoarce versiunea cerută de client dacă o știe, altfel 2025-11-25.

Erori:

- Un apel refuzat sau eșuat pe loc (argument lipsă, permisiune lipsă, job inexistent, eroare la crearea jobului) întoarce un rezultat cu `isError: true` și mesajul real, ca modelul să-l vadă și să se corecteze.
- Eșecurile din procesare (descărcare, ffmpeg, timeout) apar în `get_job_status`, cu `status: failed` și `error`.
- Erorile JSON-RPC sunt doar pentru protocol: `-32602` tool inexistent, `-32601` metodă inexistentă, `-32022` versiune necunoscută, `-32700` body care nu e JSON.

## Autorizare și permisiuni

Header: `Authorization: Bearer <token>`. Două surse de tokenuri, care pot fi active în același timp:

- `CRON_SECRET`: tokenul unic, cu acces complet.
- `MCP_TOKENS`: listă JSON de tokenuri cu nume și permisiuni, pe o singură linie:

```
MCP_TOKENS=[{"name":"raluca","token":"<minim 24 de caractere>","scopes":["media:read","media:write"]}]
```

| Scope | Ce permite | Tool-uri |
| --- | --- | --- |
| `media:read` | citire, fără efecte | get_job_status, list_audio_library |
| `media:write` | joburi de editare | concat_clips, add_audio, add_captions, trim_clip, normalize_for_platform, add_text_overlay_image, apply_video_effects |
| `ai:generate` | generare pe bani (Vertex AI Lyria) | generate_music |

`"scopes": "*"` înseamnă acces complet. Un token vede în `tools/list` doar tool-urile lui și primește un refuz explicit, cu numele permisiunii lipsă, dacă cheamă altceva.

Rotirea unui token fără pauză: adaugi tokenul nou în `MCP_TOKENS`, muți clientul pe el, apoi scoți tokenul vechi (sau schimbi `CRON_SECRET`).

Generează tokenurile, nu le inventa: `openssl rand -base64 32`.

Serverul nu pornește cu un `MCP_TOKENS` greșit, iar în producție (`NODE_ENV=production`, setat în Dockerfile, sau pe Render) nici fără niciun token. Mesajul din log spune ce e greșit fără să afișeze vreun token, iar Render păstrează deploy-ul anterior cât timp cel nou nu pornește. Pentru un server lăsat intenționat deschis există `MCP_ALLOW_UNAUTHENTICATED=true`. Local, fără `NODE_ENV=production`, serverul pornește și fără token, ca până acum.

Ce nu face încă: joburile nu sunt separate pe token (cine are `media:read` și un job_id îi vede statusul) și nu există limită de joburi pe zi. Ambele cer o coloană nouă în `video_jobs`.

## Tools

| Tool | Ce face | Răspuns |
| --- | --- | --- |
| concat_clips | lipește clipuri, cu tranziții | job_id |
| add_audio | muzică + SFX peste video (sunetul original e scos implicit) | job_id |
| add_captions | text ars pe video | job_id |
| trim_clip | taie un segment | job_id |
| normalize_for_platform | imagine sau video la formatul platformei | job_id |
| add_text_overlay_image | text pe imagine | job_id |
| apply_video_effects | slow motion și alb-negru pe segmente, ieșire fără sunet | job_id |
| generate_music | piesă de fundal prin Lyria, salvată în bibliotecă | job_id |
| get_job_status | status, output_url, eroare | pe loc |
| list_audio_library | piesele din bibliotecă, filtrabile pe brand și mood | pe loc |

Tool-urile cu job_id sunt async: procesare în background, apoi poll `get_job_status` până la `completed` sau `failed`.
`trim_video` și `normalize_platform` sunt nume vechi, acceptate ca aliasuri pentru `trim_clip` și `normalize_for_platform`.

Un tool nou are nevoie de același nume în trei locuri: `src/mcp/tools.ts` (schema), `TOOL_POLICY` din `src/mcp/policy.ts` (scope, titlu, adnotări) și `RUNNERS` din `src/mcp/server.ts` (handlerul). Compilatorul refuză o politică fără handler, iar `npm run test:unit` refuză un tool anunțat fără politică.

## Integrare mcp-social

Output URL-urile sunt publice/semnate și se pasează direct ca media_urls / media_url în publish_social / publish_story.
Folosește ACELAȘI proiect Supabase ca mcp-social pentru flux Higgsfield -> edit -> publish fără pași manuali.

## Reguli respectate

- Idempotency key per request (retry-safe), inclusiv la generate_music.
- Timeout job 300s, failed cu eroarea ffmpeg completă.
- Nu logăm secretele (service key și tokenurile MCP sunt redactate).
- Normalizare obligatorie înainte de concat.
- Log tip+dimensiune media înainte/după transformare.
- normalize_for_platform: imagine -> sharp, video -> ffmpeg (nu se amestecă).

## Fază 2 (nu inclus)

- auto_caption (Whisper: transcript word-level -> burn-in).
- smart_cut (silencedetect + scene detect, opțional vision pass).
