# System design: BookMyShow and Uber

Two classic designs, each with **docs you read** and **code you run**. They sit
side by side so every claim in a doc points to a test that proves it.

| Design                    | Hard problem it teaches                                                                          | Read                             | Run                |
| ------------------------- | ------------------------------------------------------------------------------------------------ | -------------------------------- | ------------------ |
| [BookMyShow](bookmyshow/) | **Contention**: thousands of people want the same seat. Correctness beats speed.                 | `docs/system-design/bookmyshow/` | `apps/bookmyshow/` |
| [Uber](uber/)             | **Geo + real time**: millions of moving points, match in under a second. Speed beats perfection. | `docs/system-design/uber/`       | `apps/uber/`       |

The two are deliberately opposite: BookMyShow is a _strongly consistent, write-contended_
system (never sell a seat twice), Uber is an _eventually consistent, high-throughput,
location-driven_ system (a driver 4 seconds stale is fine). Comparing them is the fastest
way to understand CAP/PACELC trade-offs in practice.

## How to attack any system design question

Use the same eight steps every time. Each design's docs follow this order.

1. **Requirements**: functional (what), non-functional (how well), and _explicit non-goals_.
2. **Estimation**: QPS, storage, bandwidth. Numbers decide the architecture, not taste.
3. **API**: the contract. Shapes the whole system and exposes idempotency needs.
4. **Data model**: choose the store per access pattern, then the keys and indexes.
5. **High-level design**: boxes and arrows for the happy path.
6. **Deep dive on the one hard problem** (seat locking / geo matching).
7. **Scale and failure**: shard, cache, replicate; then ask "what if X dies?" for every box.
8. **Trade-offs**: say what you gave up and why.

## Reading order

- BookMyShow: 01 → 02 → 03 → **04 (the heart)** → 05 → 06 → 07
- Uber: 01 → 02 → 03 → **04 (the heart)** → 05 → 06 → 07 → 08

## Conventions used in the docs

- **Money** is integer minor units (paise/cents). Floating-point money is a bug.
- **IDs** are prefixed strings (`bkg_…`, `trp_…`) so logs are self-describing.
- Diagrams are [Mermaid](https://mermaid.js.org/), which GitHub renders inline.
- "Reference implementation" means in-memory and single-process. The docs explain how
  each in-memory piece maps to a real distributed component.
