---
name: knowledge-candidate
description: Create session Knowledge Candidates after explicit user intent, from a knowledge proposal or a card the user states.
---

# Knowledge Candidate

Use this skill when the user asks to create a Knowledge Candidate.

1. From a knowledge proposal link, call `knowledge_candidate_create` with `proposal` set from the link and the items the user chose. Otherwise state the exact title, type and body.
2. Pass `explicitUserIntent: true`.
3. Report each created Candidate as awaiting review in Knowledge Center, and each item not created with its reason.
