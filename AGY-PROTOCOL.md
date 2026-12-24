# AGY protocol contract

## Scope

`index.ts` registers the Antigravity extension. It sends Cloud Code (CCPA) requests directly. The HTTP and telemetry details below use a live capture of the agy 1.5.32 consumer CLI on macOS arm64. The adapter's tests use local fixtures and loopback servers, not live Google services.

| Code | Responsibility |
| --- | --- |
| `stream.ts`, `protocol.ts`, `wire.ts` | Build generation requests, labels, typed schemas, and protobuf enums. |
| `native-code-mode.ts`, `cell-tools.ts` | Project the Eval catalog and map tool references in JavaScript and Python cells. |
| `auth.ts`, `native-identity.ts`, `native-models.ts` | Handle consumer OAuth, provisioning, client identity, and account model discovery. |
| `native-control.ts`, `native-config-store.ts` | Fetch account settings, cache the gzip threshold, and write trajectory ACLs. |
| `native-telemetry.ts`, `native-telemetry-client.ts` | Manage per-runtime Clearcut clients, the 200-event/5-second queue, retries, metalogger windows, upload reports, and shutdown flushing. |
| `native-telemetry-events.ts`, `native-telemetry-schema.ts`, `native-protobuf.ts` | Build dynamic agy 1.6.1 event payloads from the extracted JetskiTelemetryExtension schema and encode protobuf wire data. |
| `transport.ts`, `native-bridge.ts`, `native-http/` | Route requests to the local Go HTTP and TLS sidecar and manage its lifetime. |
| `native-tls-profile/`, `build-native-http.ts` | Extract the installed CLI's TLS profile and build the sidecar with a Go overlay. |

## Reference versions

The audited agy 1.6.4, 1.6.0 and 1.5.32 binaries and the nine 1.5.31 platform binaries yield the [same ClientHello profile](#tls-profile-and-build). Their versions and changelists differ. A live 1.6.4 capture matches the CCPA headers, endpoints, generation request shape, tool declarations, telemetry framing and 1024-byte gzip threshold below; the generation request did not add fields. Back-to-back 1.6.1 and 1.6.4 captures matched on endpoints, headers (User-Agent version and changelist only), the generation key tree, all 15 tool declarations, the model roster and experiment flag sets. Earlier references are listed by SHA-256:

| Version | Reference | SHA-256 |
| --- | --- | --- |
| 1.6.4 | macOS arm64 identity, cl `1051926885` | `13582618a5470511c1fdecfb77f725757076785defb807e6803a06413e43f926` |
| 1.6.1 | macOS arm64 identity, cl `1048171266` | `dac8e7543ff4327494157505beac2f0ceb9f4f36c8a2040a7508da451c3c202f` |
| 1.6.0 | macOS arm64 identity, cl `1046865824` | `9889c696113f356c7e76061a569c38a992d375c55b611a27b4081a3f8ca74a4f` |
| 1.5.31 | macOS arm64 identity | `e130e3cffb6889ae5ecde7e156f88d1cad228d453c9ee1992970f64865998dd8` |
| 1.5.29 | Protocol observations | `73515a20ad4c9902aabf1bb2198099eaf1d9b5d96b700c96d16dbc166a1093a4` |
| 1.5.27 | Transport analysis | `55432efe2bd326182fcdba1d7492a31e2e5b10ce8282beee6e3951e25131ffd3` |

### 1.5.29 compatibility

- A 429 with `google.rpc.ErrorInfo.reason = NON_RETRYABLE_QUOTA_EXCEEDED` and status `RESOURCE_EXHAUSTED` stops HTTP retries. An explicit `x-should-retry` header takes precedence.
- The adapter assembles streamed `functionCall.partialArgs` before handing the call to OMP. Calls with complete `args` keep their existing behavior.
- The adapter counts `cacheWriteTokensDetails[].tokenCount` as cache writes, not ordinary input. Usage snapshots replace each other within one segment; billed usage adds across continuation segments.
- `cacheRetention: "none"` sends `request.cacheControl.mode = OFF`. The adapter does not invent a default TTL or mark message parts for caching.
- Login displays the label and description from the active tier's `quotaAccessOverride` when available. These fields describe quota access; they do not grant it or change project selection.

### 1.6.4 compatibility

- The 1.6.1 to 1.6.4 function diff leaves the CCPA request path unchanged: `ccpa.buildRequest` (8464 bytes), `ccpa.buildFunctionDeclaration` (1664), `ccpa.buildFunctionDeclarations` (448), `ccpa.buildToolConfig` (960), `main.newMetadata` (288), `main.currentClientIdentity` (448), `newCloudCodeTransport` (480), `cloudCodeProxyFunc` (160), `GenerateStream` (1264), `openCCPAContinuationStream` (624), `continuation.sleepForMidStreamRetry` (672), `fetchRetrieveUserQuotaSummary` (1328), `fetchAdminControls` (1264), `WriteTrajectoryACLs` (272), `listExperimentsFlag` (1360), `fetchAvailableModelsFromBAIC` (288) and the telemetry transport and Clearcut clients are normalized-identical.
- The client identity and headers keep their format: `(*CodeAssistClient).userAgent` delegates to the new `telemetryUserAgent` with the same disable check and `userAgent` builder, and `setHeaders` delegates to `setCommonRequestHeaders`, which still sends `User-Agent`, a conditional `X-Goog-Request-Reason`, and `Content-Type: application/json` for POST only. `ccpahttp.normalizeHTTPError` only inlines `Status.GetMessage`.
- CCPA response handling changed only internally: `NewResponseStream` derives a default usage identity (`defaultUsageIdentity`) that `receiveLocked` fills into empty response usage fields, `convertThought` adds a guard and a converter flag, and media capabilities add audio MIME types. The adapter reads the CCPA JSON response and does not reproduce these internal response objects.
- Embedded protobuf descriptors: `v1internal/{prediction_service,cloudcode,onboarding}.proto` and `businessaicode/v1main/prediction_service.proto` are identical. `model_configs.proto` adds optional `ModelDetails.supports_kv_blocks` (field 49, additive). `master/content.proto`, `master/tool.proto`, `v1beta1/tool.proto` and `master/prediction_service.proto` change only an eligibility option value, and `gca/aicode/v1main/prediction_service.proto` only v1alpha annotations. `remote_agent_proxy.proto` adds remote-agent messages the CCPA adapter does not use. `clientanalytics.proto` keeps identical fields and enums (`RetainImports` removed, option and packed representation only), and `clearcut_go_client_telemetry.proto` is identical.
- The `JetskiTelemetryExtension` payload field table used by `native-telemetry-schema.ts` is unchanged. 1.6.4 adds optional fields to `CortexMetrics` (21 `root_conversation_id`, 22 `is_battle_mode_fork`), `codeium_common.ModelFeatures` (33 `supports_kv_blocks`, 34 `supports_media_generation`) and `TextBlock` (6 `display_group`) that the adapter does not emit. Telemetry framing, the 1024-byte gzip threshold and upload reports are unchanged; the new client-side redaction helpers do not alter the events built here.

### Client identification

The agy 1.5.32 capture shows the following CCPA and AICode headers on macOS arm64:

```http
User-Agent: antigravity/cli/1.5.32 (aidev_client; os_type=darwin; arch=arm64; cl=1045645575; auth_method=consumer)
X-Aicode-Account-Track: consumer
```

`native-identity.ts` uses the host OS and architecture and reads the version and changelist from the selected agy binary. The last User-Agent attribute is `auth_method=consumer`. The adapter omits telemetry attributes and sends [telemetry](#telemetry) separately.

If set, `PI_AGY_PATH` selects the only candidate. Otherwise the resolver checks `PATH`, `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, then `~/.omp/antigravity-cli/bin/<version>/agy` in descending version order. On Windows it looks for `agy.exe`.

The resolver scans 4 MiB chunks with a 1152-byte overlap without executing agy. It looks back up to 1024 bytes from `<SCRIPT<IFRAMERar!` for a newline-terminated, NUL-padded version; agy 1.5.x places the version directly before `\r\x1a ,9F<SCRIPT<IFRAMERar!`, while agy 1.6.0 separates it from the anchor with table data. This anchor excludes earlier decoy versions. Only if the anchor yields no version does the resolver use a standalone semver followed by `\n\0\0`. The changelist comes from `googlefile:/google_src/files/<changelist>/depot/google3` or the diagnostic `changelist <cl> with baseline ...`.

The resolver caches each valid pair by path and `dev:ino:ctimeNs:mtimeNs:size`. If no candidate provides both values, `resolveNativeClientIdentity()` throws before the adapter sends the request. The User-Agent never falls back to a stale version or changelist. Building the sidecar also requires a supported agy binary.

### Historical 1.5.9 to 1.5.12 differences

| Area | Result |
| --- | --- |
| Generation stream | No-data idle timeout 5 min → 10 min. |
| Retry | Server-requested retry-after allowance 30 s → 4 min; mid-stream failures are newly classified as retryable. |
| HTTP contract | Unchanged in the compared functions: `POST /v1internal:streamGenerateContent?alt=sse`, HTTP/1.1-only transport, header construction, chunked generation bodies. |
| Tool contract | `functionDeclarations`, `toolConfig` and tool call/result conversion unchanged across 54 built-in tool functions. Only tool *execution* policy changed (sandbox settings/credential file read restrictions, CRLF line-ending preservation on append). |

The stream watchdog defaults to five minutes, matching agy 1.5.26's restored deadline. It guards raw response-body reads before SSE decoding, so metadata and keepalive bytes count as activity rather than requiring a text/tool delta (`ev_4d0360eb668550ddc8077b78625982aeba0ecc159653dacd1012217c20c4ac39`). The extension preserves the host's environment and per-call `streamIdleTimeoutMs` overrides, including `0`. It sets a four-minute retry-delay cap unless the caller supplies `maxRetryDelayMs`, including `0`.

### Direct CCPA compatibility

This extension sends CCPA requests, not ACP sessions. ACP additions such as `session/fork`, `autoReview`, HTTP MCP registration, and lazy MCP tool loading do not change this interface.

The agy 1.5.27 binary separates CCPA request conversion, HTTP/SSE transport, and continuation into codec, transport, and common continuation packages. The compiled outer request and response getter lists match 1.5.13. That observation does not establish byte-for-byte parity of nested schemas or payloads.

The host's user-content contract accepts text and images, not ACP audio, video, or PDF blocks. The extension sends HTTP/SSE directly and reuses the current SDK's exported Google response, continuation, retry and error helpers. It does not dispatch to the removed `google-gemini-cli` provider. Local receivers verify this request/response path; they do not establish live Google acceptance.

The dependency declarations follow `latest`; `bun.lock` records the installation tested here (OMP packages 19.4.11). SDK 19.3 removed the old Antigravity provider, OAuth policy and discovery catalog, so this extension now owns those integrations while retaining the `google-antigravity` account identity.

## HTTP transport

The default CCPA base URL is `https://daily-cloudcode-pa.googleapis.com`. A nonempty `CLOUD_CODE_URL` sets the base for provisioning, discovery, and default generation. The adapter removes trailing slashes, preserves a base path, and never retries an implicit sandbox host. A model roster cannot replace a caller-selected generation endpoint. Dispatch, framing, compression, and redirect handling share the CCPA operation classifier.

### Protocols and headers

The Go sidecar uses these settings for the adapter's requests. The HTTP column shows the protocol observed in the agy 1.5.32 capture. HTTP/1.1 requests let Go's transport add `Accept-Encoding: gzip` in its automatic header position after caller headers; `transport.test.ts` verifies the raw header order and captures raw HTTP/2 preface, `SETTINGS`, `WINDOW_UPDATE`, `HEADERS` and `DATA` frames for `play.googleapis.com/log`.

| Destination | HTTP | TLS ALPN offer | User-Agent |
| --- | --- | --- | --- |
| CCPA control, model discovery, and generation | HTTP/1.1 | `http/1.1` | [CLI identity](#client-identification) |
| AICode `/v1alpha:fetchConfig` | HTTP/1.1 | `http/1.1` | [CLI identity](#client-identification) |
| OAuth token exchange, refresh, and `/oauth2/v2/userinfo` | HTTP/1.1 | `http/1.1` | `Go-http-client/1.1` |
| `play.googleapis.com/log` | HTTP/2 | `h2,http/1.1` | `Go-http-client/2.0` |

The CLI's `newCloudCodeTransport` removes `h2` with `stripHTTP2NextProto`. The sidecar disables HTTP/2 by default. Only telemetry sets `http2: true`, which enables HTTP/2 negotiation and uses a separate connection pool.

CCPA and AICode requests send `Authorization: Bearer <access-token>` and `X-Aicode-Account-Track: consumer` with the CLI User-Agent. JSON POST requests add `Content-Type: application/json`. Config and operation-polling GETs have neither a body nor a `Content-Type` header. The sidecar requests gzip responses with `Accept-Encoding: gzip`.

Generation accepts only nonempty `X-Goog-Request-Reason` and `X-Goog-User-Project` values from model or per-call headers. Header names are case-insensitive, and per-call values take precedence. Callers cannot replace the consumer credential or account track. The adapter does not add `Accept`, `X-Goog-Api-Client`, or `X-Client-Data`.

Uncompressed generation uses HTTP/1.1 chunked framing. The sidecar does not replay generation bodies on 307 or 308 redirects. JSON control requests and OAuth form submissions have known byte lengths.

### Control warmup and trajectory ACLs

Model discovery calls `POST /v1internal:fetchAvailableModels` for each account. Discovery starts warmup only if the account has a project and the roster contains at least one model. After checking the roster, a stream starts or joins the warmup for its access token. The adapter runs warmup once per token, including after a token refresh.

The stream uses `options.fetch ?? antigravityFetch` for every request it sends. This includes roster lookups, warmup, ACL writes, generation, telemetry batches, and upload reports. Joining an existing warmup does not change its fetch implementation.

Warmup sends these requests in order. Each CCPA operation uses `POST /v1internal:<operation>`.

| Operation | Request body | Result used by the adapter |
| --- | --- | --- |
| `loadCodeAssist` | `{"metadata":{"ideType":"ANTIGRAVITY"}}` | `paidTier.id` or `currentTier.id` |
| `fetchAdminControls` | `{"project":"<project>"}` | No response fields used |
| `fetchUserInfo` | `{"project":"<project>"}` | `regionCode` |
| `retrieveUserQuotaSummary` | `{"project":"<project>"}` | The [usage adapter](#account-quota) queries quota separately. |
| `listExperiments` | `{"project":"<project>"}` | `flags[]` |
| `GET https://aicode.googleapis.com/v1alpha:fetchConfig`, twice | No body | `experimentConfig.experimentFlags[]` |

`AICODE_ENDPOINT_URL` overrides the AICode base URL. CCPA's `fetchUserInfo` is a separate request from the OAuth userinfo GET.

Before generation, the stream sends `POST /v1internal:writeTrajectoryAcls` to the selected generation endpoint with `{"trajectoryId":"<trajectory-id>"}`. It uses `request.labels.trajectory_id` after `onPayload` if the value is a nonempty string. Otherwise it uses the session's trajectory ID. Concurrent requests share a write for the same token, normalized endpoint, and trajectory. Only a successful HTTP response is cached. A later generation can retry a failed write.

Each warmup request and ACL write has a 10-second timeout. A failure does not block discovery or generation. Final shutdown cancels pending control requests and clears the cached thresholds and ACL state.

### Telemetry

`native-telemetry.ts` posts protobuf batches to `https://play.googleapis.com/log` with `Content-Type: application/octet-stream`. The fixed 1.5.32 capture templates and their placeholder materializer were removed. Event payloads are now built at runtime from the agy 1.6.1 `JetskiTelemetryExtension` descriptor table (`native-telemetry-schema.ts`); the historical capture stays in the separate `antigravity-agy-audit` repository as a reference artifact only.

Startup telemetry records one native `startup_completed` analytics event with the measured `project_resolved_ms` from control warmup and `duration_ms`; numeric `ExtraMetadata` values also carry field 3 (`int_value`). Generation telemetry builds trajectory and state-initialization events once per trajectory (native state fields 3/4 included), then a `time_to_first_token` analytics event, a trajectory step, generator metadata for planner and model with the packed step index, and execution metadata from the actual response ID, request trace ID, model, tier, region, token usage, latency, and stop reason. Trajectory and state-initialization events settle independently, so a split upload delivered before expiry does not suppress the undelivered initialization event. Events that OMP does not trigger are not synthesized. Upload-report `LogEvent` entries use only field 1 (timestamp) and field 6 (source extension), not field 11. The trajectory workspace URI is sent only when explicitly supplied; `process.cwd()` is never synthesized as a workspace path. Persistent installation IDs are stored per account profile in the agent state directory; `(host session ID, account profile)` pairs map to deterministic UUIDv4 wire cascade values. Shared extension fields are emitted in native order (`16, 17, 18, 19, 22, 24, 25, 27`) followed by the payload field, and each event code is the payload field number minus one.

Each runtime owns a Clearcut client with the native state machine: a FIFO queue capped at 100,000 events / 512 MiB, uploads capped at 200 events / 120 MiB, a 5-second loop timer after synchronous flushes, and one bounded final flush on shutdown; shutdown is also bounded when a periodic upload is already in flight or a final upload ignores abort, and concurrent flushes serialize without duplicating a queued batch. Overlapping tokens for the same account, project and trajectory coordinate initialization claims so both initialization events are delivered once without duplicates. HTTP 200 is the only success; 408/429/5xx retain events for later flushes; other non-200 statuses drop and count events. Authentication defers up to three times when a token is unavailable. The client supports a refresh-capable token provider with a three-attempt 401 replay budget; production telemetry supplies the fixed runtime request token and drops a 401 batch without replay because OMP refreshes credentials on the next generation. Each queued batch and upload report remains bound to the caller transport that enqueued it. Final shutdown drains telemetry before the owning transport is closed.

| Batch | `logSource` | Authorization | Payload |
| --- | --- | --- | --- |
| CLI events | `2747` | Bearer token | `clientInfo` includes `clientType = 16` and a nested message with the OS, CLI version, and `antigravity-cli`. |
| Upload report | `2992` | None | `clientInfo` contains only `clientType = 16`. The report batches Clearcut metalogger windows for source `2747`. |

The metalogger accumulates `num_records_logged`, drops, and upload statistics in 60-second-checked windows partitioned by originating transport, so each upload report stays bound to the transport that produced its events. A window is flushed at 3600 seconds, or at 300 seconds when upload payload bytes exceed 1 MiB, and on shutdown with `is_final` set. Windows carry a Unix-seconds-high-32-bit `logger_id`, incrementing sequence number, source `2747`, start/end times, and nested upload statistics. Fields 20 and 21 both equal the pre-gzip request body size; fields 13/18 record uploaded/removed events, field 15 records logged event count, field 22 records the upload result, and field 24 marks the final upload.

Clearcut uses the fixed agy 1.6.1 threshold of 1024 bytes for authenticated event batches. At or above that size, the sidecar uses the default gzip level without a size cap or a minimum savings check. It never compresses unauthenticated upload reports. Token expiry aborts that runtime's control requests and drops queued telemetry while cancelling in-flight uploads without sending a final report.

### Request compression

In the agy 1.5.32 capture, both `fetchConfig` responses supplied the 1024-byte threshold for `gzip-request-min-bytes`. The `listExperiments` flags contained the same value. The adapter resolves the minimum size for generation requests in this order:

1. A nonempty `AGY_GZIP_REQUEST_MIN_BYTES` overrides the server setting. Use a positive decimal integer. Zero, negative, or invalid values disable request compression.
2. If the variable is unset or empty, the adapter uses the first valid flag in the two `fetchConfig` responses, in request order.
3. If neither response supplies a valid flag, the adapter uses the `listExperiments` flag.

The adapter caches the server threshold by bearer token. A server value of zero disables compression without consulting lower-priority flags. Without a positive threshold, the sidecar leaves the body uncompressed.

For generation requests, the original body must meet the minimum, be at most 128 MiB, and shrink by at least `max(1, floor(originalBytes / 16))` bytes. The sidecar sets `Content-Encoding: gzip` and the compressed `Content-Length`. Compressed generation requests use that length instead of chunked framing. The sidecar skips bodies with an existing content encoding and never compresses control or OAuth requests.

If a compressed request receives HTTP 415 without a redirect, the sidecar closes the response body and retries once with the original body. It disables compression for that host across both generation and Clearcut policies until shutdown. A POST-to-GET redirect clears the generated compression state, so a later GET 415 cannot replay the POST.

Craft evidence: the native override string is `ev_7697f2bb8ccfc92ceada40ba53ec6d39066f66066c81431aa70aaab1c900ac4f`; compression and HTTP 415 handling are `ev_28fdbf947e0382394a7d9cb00450046b8f6f3f9bd03c3cf2f22d460ac8a2aa1d` and `ev_b00f411254dcace923d3dd12af2749af72934bd15ec84074bdfcce2d73b1e196`. These are static observations, not a live capture of 1.5.27 request headers.

### Project provisioning

Login provisions the project separately from [control warmup](#control-warmup-and-trajectory-acls). It starts with `POST /v1internal:loadCodeAssist` and `{"metadata":{"ideType":"ANTIGRAVITY"}}`. If the response has a project but no `paidTier`, the adapter repeats the lookup with `cloudaicompanionProject`.

If `currentTier` is absent, the adapter calls `POST /v1internal:onboardUser` with `{"tierId":"free-tier","metadata":{"ideType":"ANTIGRAVITY"}}` and polls `/v1internal/{operation.name}` about once per second. The completed operation's `response.cloudaicompanionProject.id` takes precedence over the initial project. The adapter checks access through `POST /v1internal:fetchAvailableModels` with `{"project":"<project>"}`. A separate model probe without a project sends `{}`. Model discovery does not add request IDs, entitlement, or location fields.

Craft evidence: configured endpoint/callback `ev_5ddbd6d442cb05d1af5d81dd76606b16217e6c0a3ee2a036a69dbd1fe5655129`, `ev_6ddce89f636dc567e966550df35939567a07bc4c226efeac20841bd3011da364`; generation path/query `ev_05ee08b65a87510173aba50dd718f52711180a2d586e48032d2fadda51b372e1`; consumer header construction `ev_13284132812da1e257d9573cdc899c48e495925b1d8effc8914a3bed6d6ff487`; provisioning caller/operation handling `ev_dd441e704fb718302b32bbd474571e038eeae7a5ee01963b2099153a094deba2`, `ev_72ba9d698d6b5a8c5fa40cd457dc8b47e3134776a2478c30ef168d22a6e668c4`, `ev_a5ec6f92a25f50c01fc63060795c4d304dc0c6c1b39261302a90d8cf1c8fc39d`.

### Connection pools, TLS, and proxies

`native-http/main.go` handles upstream connections, TLS, request framing, redirects, gzip, and SSE streaming. `transport.ts` adapts OMP requests and responses and hosts the loopback identity callback. There is no Node HTTPS fallback. Go forwards status and headers before decoding a gzip response. It removes `Content-Encoding` and `Content-Length` from the decoded response. Redirect mode `error` closes the response and fails without following or replaying the request.

The sidecar disables TLS session caching. Each transport keeps up to 100 idle connections across hosts and closes idle connections after 90 seconds. This limit does not cap active streams. TCP keepalive uses a 30-second interval. The Go transport sets no response-header timeout or overall SSE deadline. The adapter applies its stream watchdog separately.

The pool key hashes the TLS configuration, proxy mode and URL, proxy environment, proxy verification setting, TCP and TLS timeout settings, and `http2` mode. The TLS configuration includes the CA, client certificate, private key and passphrase, `rejectUnauthorized`, server name, and verification URL. Client keys support legacy encrypted PEM and PKCS#8 `ENCRYPTED PRIVATE KEY` with PBES2, PBKDF2 using HMAC-SHA1/256/384/512, and AES-128/192/256-CBC.

Each JavaScript `checkServerIdentity` callback has its own tokenized loopback URL and pool. Go invokes it through `VerifyConnection` during each new destination TLS handshake, including redirect hops. With the default `rejectUnauthorized: true`, Go verifies the certificate chain and server-auth usage first. The callback replaces the hostname check. With `rejectUnauthorized: false`, Go skips chain verification but still calls the configured callback.

Go posts `{hostname, peer:{raw}}` with the base64 DER leaf certificate. The extension reconstructs the peer with `node:crypto`'s `X509Certificate` and replies with `{ok:true}` or `{ok:false,error:{kind,message}}`. Denials, errors, timeouts, and non-2xx responses abort the handshake. The loopback request uses no proxy or keep-alive and shares the handshake deadline.

`resolveProxy` recomputes proxy policy on each hop. It applies `NO_PROXY`, local and metadata host bypasses, then checks `PI_PROXY_GOOGLE_ANTIGRAVITY`, `PI_PROXY`, the scheme-specific proxy, and `ALL_PROXY`, including lowercase variants. The sidecar rejects proxied plain HTTP requests. CONNECT sends `User-Agent: Go-http-client/1.1` between `Host` and `Proxy-Authorization`.

HTTPS proxy TLS uses the proxy hostname for SNI and offers `http/1.1`. It uses the request's CA roots unless `NODE_TLS_REJECT_UNAUTHORIZED=0` disables proxy verification. Destination TLS keeps its own SNI, ALPN, client certificate, verification, and identity callback. Direct and proxy TCP dials default to 30 seconds. Destination and HTTPS proxy TLS handshakes default to 10 seconds. Set `AGY_TCP_DIAL_TIMEOUT_MS` or `AGY_TLS_HANDSHAKE_TIMEOUT_MS` to a positive number of milliseconds to override these deadlines.

Each attempt tracks its pending connections, including proxy tunnels. Cancellation aborts pending dials. Established connections detach for pooling. Final shutdown cancels pending work and stops the sidecar.

A logical generation retains its originating transport lifetime across discovery, retry waits and continuation legs. On session shutdown, the extension calls the public `context.abort()` only for a selected Antigravity model. OMP's owning agent signal then cancels initial credential resolution and SDK credential retries as well as the adapter, even if a new registration replaces it.

### TLS profile and build

`native-tls-profile/profile.py` derives the ClientHello profile without executing agy. It supports thin Mach-O, PIE and static ELF64, and PE32+ on arm64 and amd64. The ELF reader handles relative relocations, including Android APS2 packed relocations. The extractor checks the supported ciphers, groups, key shares, signatures, versions, extension order, ECH GREASE parameters, and ALPN. These are semantic checks, not version-pinned function hashes. Unsupported layouts or values stop the build rather than reusing an old profile.

The installed macOS arm64 agy 1.5.32 binary, changelist `1045645575`, yielded the same TLS profile as the audited agy 1.5.31 artifacts, changelist `1044443475`. The audited agy 1.6.4 binary, changelist `1051926885`, yields the same profile as well. The 1.5.31 comparison covered `darwin_arm64`, `darwin_amd64`, `linux_arm64`, `linux_arm64_musl`, `linux_amd64`, `linux_amd64_musl`, `windows_arm64`, `windows_amd64`, and `android_arm64`.

| ClientHello field | Observed profile |
| --- | --- |
| Ciphers | `c02b c02f c02c c030 cca9 cca8 c009 c013 c00a c014 1301 1302 1303` |
| Groups | `4588,4587,4589,24,25,29,23` |
| Signatures | `0904 0905 0906 0804 0403 0807 0805 0806 0401 0501 0601 0503 0603` |
| Versions | `0304 0303` |
| Extensions | `11,65281,23,18,65037,5,10,13,16,43,51` |
| ECH GREASE | 314 bytes |
| Key shares, group and byte length | `4588/1216`, `24/97` |

The extractor checks for `h2` and `http/1.1` in `net/http.adjustNextProtos.func1` and requires `stripHTTP2NextProto`. It uses Go's protocol order, not the comparison order in the predicate. `generate.py` overlays `native-http/profile_alpn.go` with both [ALPN offers](#protocols-and-headers). The rest of the profile is the same for both. It also overlays `crypto/tls/handshake_client.go` to set the ClientHello fields and use Go's ECH helpers for GREASE. The build leaves GOROOT unchanged.

`build-native-http.ts` reads the selected agy binary's Go build version and uses a cached matching toolchain when available; otherwise it falls back to Go 1.27.5 with `GOEXPERIMENT=boringcrypto` and reports the fallback in verbose builds. Linux builds require a C compiler and `CGO_ENABLED=1` to compile the BoringCrypto backend. macOS and Windows builds use `CGO_ENABLED=0` and Go's standard crypto implementation. The audited agy 1.5.31 binary reported Google's internal `go1.28-20261211-RC00`, and the audited 1.6.4 binary reports `go1.28-20261220-RC00` and builds with the Go 1.27.5 fallback here. The sidecar uses public Go for the rest of TLS and for HTTP/2, so matching ClientHello fields does not imply identical TLS records or HTTP/2 frames; `transport.test.ts` additionally captures the sidecar's raw HTTP/1.1 headers and HTTP/2 frames.

On first use, the sidecar builds in the platform cache directory, under `~/Library/Caches/antigravity-omp/native-bridge` on macOS. Concurrent callers share a matching build. The cache manifest records the agy path, real path, device, inode, timestamps, and size. Replacing agy triggers extraction. If the extracted profile and build inputs match, the build reuses the cached sidecar. A change during extraction aborts the build.

The build key combines the profile hash with the toolchain selection, Go version, platform, architecture, build flags, and hashes of the build, identity, Go, and extractor sources. File stat changes trigger rehashing. `PI_AGY_GO_TOOLCHAIN` overrides the toolchain selection. The build uses `GOTOOLCHAIN=local` and `GOPROXY=off`. Extraction or build failures stop the request.

## OAuth

The extension imports the consumer client ID from the SDK and supplies the installed-application secret. The SDK no longer provides a `google-antigravity` auth policy. The authorization-code flow uses these settings:

- Authorization endpoint: `https://accounts.google.com/o/oauth2/auth`.
- Redirect: `http://localhost:<ephemeral-port>/auth/callback`.
- `response_type=code`, `access_type=offline`, `prompt=consent`, random state, and PKCE S256. The token exchange includes `code_verifier`.
- Scopes, in order: `https://www.googleapis.com/auth/cloud-platform`, `https://www.googleapis.com/auth/userinfo.email`, `https://www.googleapis.com/auth/userinfo.profile`, `https://www.googleapis.com/auth/cclog`, `https://www.googleapis.com/auth/experimentsandconfigs`, `https://www.googleapis.com/auth/aicode`.
- Token exchange and refresh use `POST https://oauth2.googleapis.com/token` over HTTP/1.1 with `User-Agent: Go-http-client/1.1`. The client credentials are in the form body, matching `AuthStyle=1`.
- Login requests the email address with a best-effort `GET https://www.googleapis.com/oauth2/v2/userinfo` over HTTP/1.1. It sends bearer authorization and `User-Agent: Go-http-client/1.1`.

The extension reuses OMP's bundled OAuth callback flow and PKCE generator for the localhost listener, state validation and cancellation. It supplies the consumer authorization URL, token exchange and refresh without importing the unbundled registry engines. Login requires explicit interactive account-risk acknowledgement before supplying an authorization URL and performs consumer project provisioning. It does not execute agy or ACP.

Run `bun install` in the extension checkout before loading it, including when linked from `~/.omp/agent/extensions`. Keep its local `node_modules` for SDK exports that are not bundled with OMP. `omp models google-antigravity --no-extensions -e ./index.ts --json` lists models without a generation request, but signed-in accounts still require online model discovery.

The extension imports the published SDK modules directly. The [19.4.11 loader](https://github.com/can1357/oh-my-pi/blob/v19.4.11/packages/coding-agent/src/extensibility/plugins/legacy-pi-compat.ts) rewrites host-known Pi imports to bundled modules and resolves remaining package dependencies through their exports. There is no separate runtime/type adapter or relative import into SDK source files.

The CLI also contains enterprise/WIF, ADC, remote authentication and API-key paths. This change aligns the existing consumer OAuth provider; those separate authentication products were not implemented or exercised.

## Account quota

The usage adapter calls `POST /v1internal:retrieveUserQuotaSummary` with `{"project":"<project>"}` over the existing consumer transport. OMP supplies each signed-in account's OAuth credential and project through `registerProvider(..., { usage })`. The adapter reads quota only; it does not claim banked resets.

The response can contain top-level `buckets` and `groups[].buckets`. Each bucket can carry `bucketId`, `displayName`, `window`, one of `remainingFraction` or `remainingAmount`, and a protobuf Timestamp `resetTime`. The adapter displays grouped buckets once, skips disabled buckets, and does not assume a unit for `remainingAmount`.

Craft evidence: the request project and RPC call are `ev_503de34558836af93f6773aee42b556652b4bec2c08cee7dbff38b90d827ee0b` and `ev_23e4b7341aad2d6bc72882952854e3b10b7f9a9221d4b01dc95c27602284224e`. The response descriptors are `ev_617f1801ef4aa4e9f40ec1ab8283950b40be055287d4f36ea07b24a5efdc2f16` and `ev_625992ddcee0f010f6e478a250152c5bb936bf87b0d377738a8f4c9faadd1150`. These are static observations.

## Generation JSON

`POST /v1internal:streamGenerateContent?alt=sse` has these top-level fields:

```json
{
  "project": "<discovered-project>",
  "model": "<serving-model-id>",
  "userAgent": "antigravity",
  "requestType": "agent",
  "requestId": "agent/<cascade-id>/<timestamp>/<trajectory-id>/<step>",
  "request": {
    "sessionId": "-3750763034362895579",
    "labels": {
      "cascade_id": "<cascade-id>",
      "root_cascade_id": "<cascade-id>",
      "trajectory_id": "<trajectory-id>",
      "request_id": "<trajectory-id>-<request-index>",
      "last_step_index": "<step-minus-one>",
      "model_enum": "<roster-model-enum>",
      "used_claude": "false",
      "used_claude_conservative": "false",
      "used_non_gemini_model": "false"
    },
    "contents": [{ "role": "user", "parts": [{ "text": "<prompt>" }] }],
    "systemInstruction": { "role": "user", "parts": [{ "text": "<system>" }] },
    "generationConfig": { "thinkingConfig": {} }
  }
}
```

This illustrates the envelope, not a runnable prompt. Session ID is the signed decimal FNV-1a offset basis from an empty session-source slot. Cascades are derived from the host session and account profile, so switching accounts in the same OMP session starts a distinct cascade. A primary conversation repeats its cascade as root; an explicit parent root is preserved for child conversations. Trajectory IDs, step counters, `last_execution_id` and telemetry trajectory/state-initialization tracking are scoped to the account profile and project; account switch resets them, while an in-account token refresh keeps them. Assistant thinking/text/tool signatures and reasoning are bound to an opaque owner stored in the returned assistant message's `providerPayload` (`type: "antigravityReplayOwner"`), derived from the resolved account profile, stored-row `credentialId` when present, access token, and project. History is replayed only when that owner matches the current request's owner; untagged legacy history and messages from another account, token, or project are treated as foreign. Foreign history keeps visible text and applies Gemini's native unsigned-first-call skip sentinel when needed, but omits old signatures and thinking.

The standalone builder sets `requestType: "agent"` before optional payload hooks. Effort selection uses live routed capabilities; its resolved level is serialized as the CCPA enum, including `XHIGH`, rather than the public Gemini API's lowercase spelling.

`toolConfig` is omitted when no explicit choice was supplied. Explicit `auto` sends `VALIDATED` for native Gemini targets, using the account roster's `modelProvider` and `apiProvider`, and `AUTO` otherwise. Numeric values and exact protobuf enum names are recognized. The native `InferAPIProviderFromModelName` exceptions can resolve Anthropic/OpenAI names when a Google-family API provider was supplied; the extension mirrors those exact rules, not a new Gemini-name taxonomy. Opaque names such as hydrogen, neon and carbon retain their metadata-based classification. Explicit `required` sends `ANY`, `none` sends `NONE`, and a named function sends `ANY` with `allowedFunctionNames`. These explicit settings remain present even without tool declarations. Sampling parameters, `userPromptId` and opt-in `enabledCreditTypes` are absent.

The captured Gemini 3.8 Flash Low request has `maxOutputTokens: 65536` and `thinkingConfig: {"includeThoughts":true,"thinkingLevel":"LOW"}`; the model 4.6 has `maxOutputTokens: 64000` and `thinkingConfig: {"includeThoughts":true,"thinkingBudget":1024}`. These values belong to roster/model selection rather than global constants.

### Request derivation in the extension

`index.ts` registers the stable `antigravity-cli` API, including for cached models in one-shot CLI loading without session events. `stream.ts` builds the native request from the original options, messages, and tool schemas. It uses the [stream's fetch implementation](#control-warmup-and-trajectory-acls) and passes decoded CCPA responses to the SDK's public Google stream helpers.

The public model catalog unions reasoning support and effort tiers across signed-in accounts. Generation still uses the selected account's own live routes and metadata; public capabilities do not become another account's wire rows.

The model-modifier bootstrap references only a genuine discovered row's ID and name, so it does not become a permanent override of discovered limits. Cached models keep the stable API without a rebinding layer. Cached public metadata does not replace the lazy account-specific wire probe.

`native-models.ts` retains the successful `fetchAvailableModels` response by authorization header and normalized endpoint. The startup refresh uses `online` mode: the normalized disk cache lacks the raw native fields (`ApiProvider`, `MinThinkingBudget`, `SupportsThoughtCirculation`) even when its TTL is valid. A lazy generation probe uses the caller's fetch implementation and preserves authentication refusals for the host's refresh/rotation logic. A missing row stops generation instead of guessing an opaque model enum or using another account or endpoint's metadata.

The adapter intersects each `groupedModels` entry’s `supportedThinkingLevels[].thinkingSuffix` with OMP efforts and the account’s live model IDs. It prefers `<base>-<effort>` over `<base>-tiered-<effort>` and honors `defaultThinkingSuffix` when available. For example, `gemini-helium` exposes low, medium, high and xhigh when all four exist. The separate Orchestrator row is not a tier. Older Gemini and Claude rosters can supply effort suffixes without grouping metadata. Legacy shared-budget routes remain explicit.

The catalog value 100 for XHigh corresponds to `XHIGH` in the request. CCPA encodes `MAX` as 6. CLI discovery accepts either the serialized provider key or the plain access token supplied before session startup.

The **actual CLI caller always forces typed schemas**, including Gemini 4 and unknown providers. At `0x101fa6740` it constructs the `BuildRequest` config at `sp+0x98`; at `0x101fa67c8–67d4` it unconditionally sets `config+0x88` to true before calling the codec. The codec's generic JSON-default branch is therefore not the CLI contract. `stream.ts` makes one unconditional typed call rather than selecting a format from provider or model names. Craft evidence: `ev_3c3a728c198c108816489fc776beb467215d9c05c730817c9cfa03d2281af6bb`.

The typed conversion emits `parameters` and preserves `title`, explicit `nullable=true`, `propertyOrdering`, `example`, and property-count bounds. Required names are deduplicated after checking the converted properties. Enum strings survive; numbers and booleans become strings, while nulls and containers are omitted. Positive length, item, and property bounds truncate to int64 decimal strings and saturate at the positive int64 limit. JSON-only combiners, references and arbitrary schema keywords are not invented as typed fields.

The low-level codec also supports a JSON path for `parametersJsonSchema`; it is tested separately and is not selected by this CLI adapter. That path preserves JSON types, combiners, references and arbitrary values, deduplicating only schema-position string `required` entries. Both formats preserve legal own property names such as `__proto__` without prototype mutation. The low-level serializer preserves a supplied `responseJsonSchema`, omitting an empty object. The host's `Tool` interface does not expose a response-schema declaration, so ordinary tools do not synthesize one.

For thinking levels `EXTRA_HIGH=5` and `MAX=6`, populated protobuf enums use numbers; `XHIGH=7` retains names. JSON Schema contents and arbitrary JSON function arguments, responses, defaults, and examples are not enum-rewritten.

History replay follows the native message-signature rule: select the first non-thought, non-call part, then the first call, then the first part, without overwriting an existing signature there. When the message's `antigravityReplayOwner` tag is absent or differs from the current request's owner, its thinking content and thinking/text/tool signatures are treated as foreign and omitted before replay; the visible text remains, and Gemini's fallback marker applies only to its first tool call when no call previously had a signature and that first call remains unsigned after message-signature attachment. Disabled thinking emits explicit `includeThoughts: false`; an empty tool list is omitted.

The newer codec supports internal structured tool responses and a custom `ModelInfo.ToolResponseKey`. The current host does not expose the former, and the native CLI roster converter does not populate the latter from the raw roster field. Tool-result `details` remain metadata, not fabricated structured output. Existing `output`/`error` wrappers, call IDs, result grouping, and text/image replay remain in use. ACP lifecycle, unsupported media contracts, native tool executors, and the unused internal `interimResponse` field are not added to this CCPA adapter.

The selected account roster key is the generation model ID. `ModelDetailsToModelInfo` puts it in `ModelName`, leaves `ChatModelName` unset, and stores `VertexModelId` separately; a raw vertex ID is not a wire-model override. The native effective API provider also determines tool-result role: Anthropic Vertex uses `user`, otherwise `model`. Craft evidence: `ev_bfd7cbc26737d5f5ab832bf667834bb0a4756c3772989e6cbd50e65913705e01`, `ev_bb7baa1ac00a6ad2aaab396ceac2a82421c1934219ce7afaa7c4b40ae9b6a9d4`, `ev_24ebafcaaa55c9decdf8d25a541afcb1b73bf4477f4f556bffc6a5f99ad728e6`.

### Response continuation

CCPA SSE wraps the Google response under `response`. On a continuation token, the next segment keeps the envelope and inner request identity, adds `request.continuationToken`, and receives a fresh outer UUIDv4 `requestId`. Transport retries within that segment reuse its UUID. For the same account and project, the next logical call keeps the trajectory and records the preceding `response.responseId` as `labels.last_execution_id`. Usage is accumulated across completed segments. A change of account or project starts a new trajectory. If no stable account or credential identity is available, a token change also starts a new trajectory.

Before each empty-output retry wait, the SDK's `onProviderRetry` observer is notified. After a successful wait, the discarded attempt's usage is reported through `onDiscardedAttempt` rather than overwritten or merged into the replacement output. A cancelled wait retains that usage on the terminal result.

The first-event deadline is floored by the resolved idle budget unless explicitly overridden. Once HTTP error status and headers are known, an unreadable diagnostic body or its internal deadline does not erase authentication recovery; caller and originating-lifecycle cancellation remain cancellation.

Craft evidence: the CCPA opener leaves the ID generator unset, the common continuation constructor installs `uuid.NewString`, and `openNextContinuationLeg` calls it before its retry loop (`ev_4151d4fbf12d4e2c826302aebfb9811c147876c67d36f67eaaf38bc4411d396c`, `ev_b6dd8a457b436f6a0c808a14dec9776a1253d219690162cb1d9ba4c7364f6e1a`, `ev_29f0d0e3dfb6e353d9c33ec49dedab6e8ebd3ff53d74f8830008e49907cdef10`, `ev_789fa670a92475ad1585d00f2c7b88452c318777298e99ab42fd25619b8d5f40`). The clone sets outer `requestId` and nested continuation bytes without replacing other request fields (`ev_052d9a0d227168604709c9dd2f5b02bfd9ffec6e48cf62772f2c9abb325e9760`).

## Tool names and contracts

Each tool has one declaration. The [alias table](README.md#툴-이름-모킹) changes only the name. The adapter serializes the original host schema through the typed codec. For example, `read_file` accepts `path` with OMP selectors, and `grep_search` accepts a regex in `pattern`. OMP validates arguments and enforces permissions.

Each request reserves names from declarations, the Eval session catalog, previous calls and explicit choices. Occupied aliases leave host names unchanged. Only one of `edit` and `apply_patch` can claim `edit_file`, with `edit` taking priority. Declarations, historical calls, paired responses and allowed names use the same aliases. Stream events and final or error messages restore host names. A catalog-only tool does not gain a top-level declaration.

## System prompt and code mode

For all `google-antigravity` models using the agent stream, the default OMP-owned prompt keeps its host context, project rules, skills and tool policy. The extension prepends only the native `agy` identity block from [`prompts/agy-identity.ts`](prompts/agy-identity.ts):

```text
<identity>
You are Antigravity, a powerful agentic AI coding assistant designed by the Google Deepmind team.
You are working with a USER to solve their task.
The USER will send you requests, which you must always prioritize addressing. User requests are enclosed within <USER_REQUEST> tags.
</identity>
```

The host prompt's tool inventory is synchronized with the final `functionDeclarations` after the awaited payload hook. Explicit custom prompts without an OMP-owned role keep their text unchanged.

Tool declarations still come from the final `request.tools` after the awaited payload hook. A separate `<antigravity-code-mode>` system-instruction part is generated in [`native-code-mode.ts`](native-code-mode.ts) from the final `functionDeclarations` and `toolConfig` restrictions. Guidance uses the native outer name (`run_workflow`, or `eval` when its native alias is reserved), respects `NONE` and `ANY`/`VALIDATED` allowlists, includes only kernels declared by the final schema, and leaves the main system-prompt part intact. Legacy `<omp-code-mode>` blocks are replaced or removed and are never emitted. The Eval session catalog and examples use the same aliases as direct calls. The adapter parses JS and Python cells to restore tool references before execution and project them on replay. Computed lookups resolve names without replacing the kernel proxy.

System-prompt branding is applied only after the caller's awaited `onPayload` hook has finished. The host's `⁂ Role` introduction changes from `You are omp's trusted coding assistant.` to `You are Antigravity's trusted coding assistant.` in the outgoing `request.systemInstruction` only. The adapter changes host role and preset labels, not arbitrary commands, paths, or URIs. The host read tool resolves only skill aliases created for the current catalog. Model names, specialist roles and all following instructions stay intact. The original context and hook-owned objects are not mutated. User messages and descriptions outside the Eval catalog remain unchanged.

## Verification

Run the following commands in the extension checkout. `bun run build:go` needs a supported agy binary, Python 3, and the Go toolchain. It prints extraction and build diagnostics and exits nonzero on failure.

```sh
bun run build:go
bun test capture-parity.test.ts native-identity.test.ts native-bridge.test.ts transport.test.ts stream-recovery.test.ts stream.test.ts extension.test.ts protocol.test.ts oauth.test.ts native-platform.test.ts
(cd native-http && go test ./...)
bun run check
bun run lint
```

`capture-parity.test.ts` covers the warmup requests, shared headers, ACL deduplication, protobuf log sources, and the server-provided gzip threshold. `native-bridge.test.ts` compares both ClientHello ALPN lists with the extracted profile. `transport.test.ts` checks HTTP/2 negotiation and the effective SETTINGS reported by Node, not raw frame bytes. These local checks do not establish live Google acceptance.

To compare downloaded platform binaries, run `AGY_PLATFORM_BINARIES=/tmp/agy-platforms bun test native-platform.test.ts`. Without that variable the test still checks rejection of unsupported formats and skips the platform comparison.

`stream-recovery.test.ts` uses loopback receivers with external sends blocked: the default five-minute SSE idle deadline, explicit ten-minute and disabled deadlines, caller retry-delay caps, immediate 429 recovery, no replay past the default four-minute cap, no retry of terminal HTTP 403 responses, and EOF without a final SSE event reported as an error after delivering partial text.
