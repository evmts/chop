# Rules

Uphill writes these rules from each metric's `description`. Write code that meets them. `uphill` scores each metric against its target, and `uphill --compare HEAD --compact` lists what a change made worse.

## EVM verification

Detect drift between production code, its audit evidence, and the solver models.

- Keep the production safety inventory and its evidence current.
- Keep the SMT models pinned to the reviewed production source.
