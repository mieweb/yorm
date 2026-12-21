---
"@yorm/core": minor
---

Add MySQL and MariaDB adapters, versioned JSON projection definitions and report
results, and pre-apply WebSocket validation with opt-in read-only sockets.

Document updates now require `documentType`; history is scoped by both type and
ID. Projection checkpoint lookups also require the document type to distinguish
documents that share an ID and mapping revision.
