# Map: owner-approved reference (2026-12-06)

`reference.html` is the approved mockup (draft 4). Open it in a browser; `#frontier`, `#highlands` or `#colony` picks a theme. The PNGs are 1440x1000 renders of each theme. Product review compares the built Map against these.

The mockup's data is hand-written for this repository. The product draws the same picture for any repository from the knowledge base at the served revision.

## What must carry over

- The Map is the home page after sign-in, with the bottleneck and the owner's decisions over it.
- 3D view you can rotate, pan, zoom and fly in (double-click); a 2D top-down switch; WebGL missing means 2D.
- Three themes: Frontier, Highlands, Colony. The viewer's choice is remembered.
- Districts are coloured lots with signs; components are buildings sized by code and shaped by role (tower: control and loop; warehouse: large core modules; tanks: storage; plant with chimneys: gates and deploy; depot: launch and install; office: services and interfaces; hut: small modules).
- Builders are bots in their account's colour at the building whose files they change; a stuck one tilts, dims and shows a red tag with how long.
- The Mainworks line is the factory, with its stage counts on a board; the waiting yard holds released items with no files yet; a railway carries verified builds to Production.
- The base reacts to the line: a merge plays the train and a burst at Production with a banner naming the item; a red main brings a storm and an alarm over the gate; night follows the viewer's clock.
- Hover shows what a component does (from the knowledge base), its size, and who is building there; click selects it, shows links as glowing arcs and fills the side card; Trace an item flies through the line step by step.
- Labels never pile up: district signs always, building and bot names when near, hovered or selected.
- Resources bar, minimap, selection card and commands as in the reference; phones stack the panels under the view.
- Motion stops under prefers-reduced-motion and with Pause.
