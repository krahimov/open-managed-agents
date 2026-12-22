---
"@openma/sdk": patch
"@openma/cli": patch
---

Match the shapes the API returns: sessions carry `agent_id`, stored events carry `data`, every list exposes `next_page`, and `agents.list({ archived })` filters. Session `status` is now typed as `idle | running | rescheduling | terminated` and `title` may be null. `oma sessions list` shows the agent again.
