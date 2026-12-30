# Changelog

Notable changes to this repository, newest first. Each PR adds a Changie
fragment under `.changes/unreleased/`; merging to `main` releases them.

## v0.7.0 - 2026-12-30

### Changed

* Dependency updates, and a change of the Dockerfile goes to the model review

## v0.6.5 - 2026-12-28

### Fixed

* Dependency updates: feat(node): update eslint to 10.17.0 (#69)

## v0.6.4 - 2026-12-28

### Fixed

* Dependency updates: feat(node): update @anthropic-ai/sdk to 1.25.0 (#68)

## v0.6.3 - 2026-12-28

### Fixed

* Dependency updates: fix(node): update @anthropic-ai/claude-agent-sdk to 0.3.358 (#66); fix(node): update globals to 17.15.1 (#67)

## v0.6.2 - 2026-12-21

### Fixed

* Dependency updates: fix(node): update prettier to 3.10.3 (#64)

## v0.6.1 - 2026-12-21

### Fixed

* Dependency updates: fix(node): update @anthropic-ai/claude-agent-sdk to 0.3.352 (#62)

## v0.6.0 - 2026-12-21

### Added

* A tier file for the merge check and a CODEOWNERS file with the same owner-only paths, so that the reviewer App can review the agent pull requests here and a review ruleset can require the review of the owner on those paths (design 0011 of tnwks-coe).

## v0.5.2 - 2026-12-20

### Security

* The privacy check reads PRIVACY_TERMS from the environment privacy, which deploys from main and v* tags only, and a PR is checked by privacy-pr.yaml with the checker of main (app-repo-template v0.20.3).

## v0.5.1 - 2026-12-19

### Fixed

* Release: the caller passes RELEASE_APP_PRIVATE_KEY by name again, so the release job in the environment release gets its key.

### Security

* The release job takes RELEASE_APP_PRIVATE_KEY from the environment release, which deploys from main only, instead of a repository secret (github-workflows v1.17.0).

## v0.5.0 - 2026-12-16

### Added

* A new conversation that finds each live conversation with a call in work waits for a free slot, first in first out, for up to BRIDGE_QUEUE_SECONDS (default 120), instead of an instant 529. Its call line has queued_ms, /health has waiting_calls, and the drain gives each waiting call the shutdown error at once.

### Fixed

* An error in the end of one conversation no longer ends the bridge or changes the exit code of the drain: closeAll goes on and logs close_error, and a home that cannot be removed (ENOTEMPTY while an engine still writes in it) logs home_not_removed. A likely cause of the exit code 1 of test_16 in the v0.4.10 image build.
* The idle time of a conversation counts from the last call or answer of its caller, not from each message of the engine. The engine sends messages while a tool call of the caller waits, so such a conversation never reached BRIDGE_IDLE_SECONDS; the tool timeout of the engine (BRIDGE_IDLE_SECONDS + 60 s) then made a model call with no caller. In production that was 74 of 76 orphan_model_call lines in 72 h, each one a wasted model call and a later rebuild.

## v0.4.10 - 2026-12-15

### Fixed

* Dependency updates: fix(node): update @anthropic-ai/claude-agent-sdk to 0.3.346 (#47)

## v0.4.9 - 2026-12-15

### Fixed

* Dependency updates: feat(node): update globals to 17.15.0 (#50)

## v0.4.8 - 2026-12-14

### Fixed

* Dependency updates: feat(node): update eslint to 10.16.0 (#49)

## v0.4.7 - 2026-12-14

### Fixed

* Dependency updates: feat(node): update @anthropic-ai/sdk to 1.20.0 (#48)

## v0.4.6 - 2026-12-07

### Fixed

* Dependency updates: fix(node): update prettier to 3.10.2 (#41)

## v0.4.5 - 2026-12-07

### Fixed

* Dependency updates: fix(node): update @anthropic-ai/claude-agent-sdk to 0.3.336 (#40)

## v0.4.4 - 2026-12-02

### Fixed

* A rebuilt call names each earlier tool call in its history text as the engine has the tool (mcp__client__<name>), not by the bare name of the caller. A model that copied the bare name from the history called a tool that the engine did not have, so the engine answered it itself and called the model again with no caller. The conversation then ended as an orphan model call, and the next call of the caller was rebuilt again, with the whole context written to the cache each time. A rebuilt conversation now goes on with its tool calls.

## v0.4.3 - 2026-12-02

### Fixed

* A call whose last answer has the tool_use ids of a live conversation goes on with it only when its history is the one that the conversation expects. A caller that compacted its history in a tool round used to go on with the engine of the long history, so its context never got smaller; that call is now rebuilt from the short history, and the rebuild line has closed history_changed. A conversation that ends with a tool call that waits now interrupts its engine first, so the engine no longer calls the model one more time with the whole history.

## v0.4.2 - 2026-11-30

### Fixed

* Dependency updates: feat(node): update @anthropic-ai/sdk to 1.14.0 (#28)

## v0.4.1 - 2026-11-30

### Fixed

* Dependency updates: chore(node): lock file maintenance (#29)

## v0.4.0 - 2026-11-30

### Added

* Two more trust domains, health and infra, with their keys in BRIDGE_KEY_HEALTH and BRIDGE_KEY_INFRA. The bridge serves five domains, keeps the conversations of each apart, and does not start when two of the five share a key.

## v0.3.6 - 2026-11-30

### Fixed

* Dependency updates: fix(node): update @anthropic-ai/claude-agent-sdk to 0.3.332 (#27)

## v0.3.5 - 2026-11-30

### Fixed

* Dependency updates: chore(container): update image docker.io/library/node to 4d00acb (#26)

## v0.3.4 - 2026-11-23

### Fixed

* Dependency updates: chore(node): lock file maintenance (#23)

## v0.3.3 - 2026-11-23

### Fixed

* Dependency updates: feat(node): update @anthropic-ai/sdk to 1.11.0 (#21)

## v0.3.2 - 2026-11-23

### Fixed

* Dependency updates: feat(node): update eslint to 10.15.0 (#22)

## v0.3.1 - 2026-11-23

### Fixed

* Dependency updates: fix(node): update @anthropic-ai/claude-agent-sdk to 0.3.329 (#20)

## v0.3.0 - 2026-11-21

### Added

* A plan_limit log line for each limit window of the plan (its status, the share used, the reset time and a passed warning threshold), from the rate_limit_event of the engine, when a value changes. The call line gets the token counts of the answer. Known names and numbers only.

## v0.2.7 - 2026-11-17

### Fixed

* An orphan model call (the engine calls the model with no caller, for example after it answered a tool call itself) ends its conversation, so the next call is rebuilt at once and does not wait out BRIDGE_CALL_SECONDS. The orphan_model_call line has the stop reason and counts of the tool calls, and a matched call logs tool_results_not_awaited.

## v0.2.6 - 2026-11-16

### Fixed

* Dependency updates: fix(node): update prettier to 3.10.1 (#10)

## v0.2.5 - 2026-11-16

### Fixed

* Dependency updates: fix(node): update @anthropic-ai/claude-agent-sdk to 0.3.323 (#9)

## v0.2.4 - 2026-11-14

### Security

* bin/privacy-check reads the denylist in two forms: the plain list, and one opaque line that `bin/privacy-check --encode` makes from it. A value that reads as neither stops the check with exit 2. Hits print as "hit: <where>" with every term in it replaced by "[term]", case is ignored outside ASCII too whatever the locale, paths print as they are rather than as escapes, no term number and no count, and a failed search stops the check instead of passing it. The same files as the next app-repo-template release.

## v0.2.3 - 2026-11-14

### Fixed

* The usage limit of the Claude plan is now 429 with rate_limit_error, before a stream starts, with a retry-after only from the plan's own reset time. The call line logs the real status of a failed call (error_in_stream for an error event), and a failed turn logs one engine_error with a clear kind, never success.

## v0.2.2 - 2026-11-13

### Fixed

* The effort of a call now reaches the engine: output_config.effort goes to the SDK effort option, and a later call with another effort changes it from the next user turn. The display of thinking (summarized or omitted) goes through. Other output_config keys are still dropped, and the log names each one as output_config.<key>. The call line of the log has the effort

## v0.2.1 - 2026-11-12

### Fixed

* A stop of the pod no longer cuts a call in work. On SIGTERM the bridge drains for up to BRIDGE_DRAIN_SECONDS (default 75): /health answers 503, a new call gets 503 overloaded_error that tells the caller to try again, and the calls in work run to their end. At the deadline it cuts what is left with the same retryable error. A rebuild line in the log now tells why a call with a history matched no live conversation (positions and kinds only)

## v0.2.0 - 2026-11-12

### Added

* The model bridge: POST /v1/messages and GET /health, a key for each trust domain in x-api-key, the conversations of each trust domain apart, the history as quoted strings when no engine is live, limits of idle time and of live conversations, and a log with no text of a conversation. Its tests run on the image in CI, with a mock upstream and the model gateway in front

## v0.1.0 - 2026-11-12

### Added

* The repository of the model bridge, from the app template: the Node package with the Claude Agent SDK pinned at 0.3.322, the pure parts of the bridge with their unit tests, and the image build
