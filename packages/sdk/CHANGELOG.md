# @openma/sdk

## 0.1.0

### Patch Changes

- [#70](https://github.com/krahimov/open-managed-agents/pull/70) [`ba523c5`](https://github.com/krahimov/open-managed-agents/commit/ba523c582b362d92fe56503f5e724b44ec00b6ca) Thanks [@krahimov](https://github.com/krahimov)! - Match the shapes the API returns: sessions carry `agent_id`, stored events carry `data`, every list exposes `next_page`, and `agents.list({ archived })` filters. Session `status` is now typed as `idle | running | rescheduling | terminated` and `title` may be null. `oma sessions list` shows the agent again.
