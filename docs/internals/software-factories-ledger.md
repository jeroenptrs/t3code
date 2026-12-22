# Software factories ledger

This ledger pins each upstream PR the factory work builds on, as the
[experimental dependencies](software-factories.md#experimental-dependencies)
rule requires. Factory code reaches these PRs only through the adapter modules
in `apps/server/src/factories/upstream/`, and `index.ts` there is the only
import point.

Check it before every upstream sync: query each listed PR and issue, graduate
what merged (drop the cherry-pick, keep the adapter, move the row below), and
re-hash the branch commits afterwards, since a rebuild changes every SHA.

No pinned PR is open. Factories once built on Home
([#15975](https://github.com/pingdotgg/t3code/pull/15975), head
`b5d05a6ebf3c0b99a097f2a197983cb1203669c6`) for its thread-management toolkit
and watch reports, but nothing used them: the Foreman delegates through
`t3_factory_delegate`, and upstream's delegated tasks wake their parent. The
adapter is gone. #15975 closed unmerged on 2026-11-20, and the fork dropped
its cherry-pick on 2026-12-22. Upstream's linked environments replace Home.

Commits on this branch are re-hashed whenever `jeroen/dev` is rebuilt on a
newer upstream base, so find them by subject when a SHA here is gone.

## Graduated

Merged into upstream `main` and carried here through the fork's rebase, not as
a pinned cherry-pick. The adapter modules stay as the single import point.

| Upstream PR                                                                                                                                                                                   | Merged     | Merge commit               | Adapter                    |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | -------------------------- | -------------------------- |
| [#30323](https://github.com/pingdotgg/t3code/pull/30323)                                                                                                                                      | 2026-11-05 | `e139768a7e`               | `freshContext.ts`          |
| [#30325](https://github.com/pingdotgg/t3code/pull/30325)                                                                                                                                      | 2026-11-05 | `99e361e415`               | inside `freshContext.ts`   |
| [#30326](https://github.com/pingdotgg/t3code/pull/30326)                                                                                                                                      | 2026-11-05 | `4aab23cd72`               | `scheduledThreadMode.ts`   |
| [#21877](https://github.com/pingdotgg/t3code/pull/21877), superseded by [#34958](https://github.com/pingdotgg/t3code/pull/34958) and [#36411](https://github.com/pingdotgg/t3code/pull/36411) | 2026-11-13 | `daed1dd327`, `aaa3dbabb1` | none: behavior, not an API |
| [#63072](https://github.com/pingdotgg/t3code/pull/63072), fixes [#33272](https://github.com/pingdotgg/t3code/issues/33272)                                                                    | 2026-12-23 | `028d0babcb`               | none: behavior, not an API |

## Not pulled

| Upstream PR                                              | Why                                                                                                                                                                                                                       |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [#31129](https://github.com/pingdotgg/t3code/pull/31129) | Open on 2026-11-05 when M4 shipped, so triggers have no delivery mode. Pull it behind an adapter in `apps/server/src/factories/upstream/` and add queue, steer, and restart per trigger.                                  |
| [#15350](https://github.com/pingdotgg/t3code/pull/15350) | Open on 2026-11-06, by t3dotgg: threads run in Docker sandboxes with their own ports and services. Pull it behind an adapter in `apps/server/src/factories/upstream/` and add `isolation: sandbox` as a per-role binding. |

## Fork changes to upstream code

Typed results for factory children change two upstream files. Offer both
upstream; when one lands, drop the fork's version and keep its test.

| Change                                                                                                    | Where                                                       | Test                                                                                        |
| --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `delegated_task.request` takes `outputSchema` and asks the child's first run for it                       | `Orchestrator.ts` `dispatchDelegatedTaskRequest`, contracts | `Orchestrator.control-reads.test.ts`, "wakes the parent once when its delegated task asks…" |
| `task_status` and `delegate_task` return the child's `output`; `delegateTask` passes `outputSchema` along | `OrchestratorMcpService.ts` `readTask` and `delegateTask`   | `OrchestratorMcpService.test.ts`, "retries terminal acknowledgement…"                       |

## Fork fixes waiting on upstream

These fork commits fix upstream issues that no pulled PR covers yet.

| Upstream issue                                                                                                                                                              | Commit on this branch                  | When upstream fixes it                                                                                                                                                                                                                       |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [#16565](https://github.com/pingdotgg/t3code/issues/16565), closed as a duplicate of merged [#23198](https://github.com/pingdotgg/t3code/pull/23198), which does not fix it | `f907bc69592`                          | Drop the fork commit's source change and keep its test in `ProviderSessionManager.test.ts`.                                                                                                                                                  |
| [#23006](https://github.com/pingdotgg/t3code/issues/23006); #63072 makes woken turns wait for their run, so the fork's `fa05c4fe9f` is dropped                              | `7990f2d482a`, follow-up `d6421da726e` | #63072 does not cover a run that ends between the check and the dispatch. Drop both commits' source changes and keep "attaches a delegated task to the run that continued its completed parent run" in `Orchestrator.control-reads.test.ts`. |
