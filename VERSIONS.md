# Via Francigena site versions

Tagged milestones so you can switch between iterated designs without losing work.

| Version | Git tag | Commit | Summary |
| --- | --- | --- | --- |
| **v1 Editorial Flagship** | `v1-editorial` | `549d554` | Run #3 unified site: Home / Route / Planner / Join, progressive markers, Alpine 3D, live leg planner, Fraunces/Source Sans editorial palette. |
| **v2 Southwark + Ordinariate** | `v2-southwark-ordinariate` | `6c2ab17` | Archdiocese of Southwark palette & Lora/Nunito, Ordinariate crest + footer lockup, horizontal-bars menu, Marian-blue footer, single `src/styles/theme.css`. |
| **v3 Accommodations & Gallery** | `v3-accommodations-and-gallery` | *(tagged HEAD)* | 351 verified stays + CSV sync workflow, Camino Ninja stage stay cards with map connectors, Route Map accommodations layer, Wikimedia landmark photo scroller & stage heroes. |

## Check out a version

```bash
# List tags
git tag -l 'v*'

# Switch working tree to Version 1 / 2 / 3
git switch --detach v1-editorial
git switch --detach v2-southwark-ordinariate
git switch --detach v3-accommodations-and-gallery

# Return to the development branch
git switch cursor/via-francigena-site-8b06
```

## Preview any tagged version

```bash
git switch --detach <tag>
npm install
npm run build
npm run preview
# open http://127.0.0.1:4173/
```

## Theme edits (v2+)

Recolour the whole site by editing the `:root` block in:

`src/styles/theme.css`

Brand references: [rcaos.org.uk](https://rcaos.org.uk/), [ordinariate.org.uk](https://www.ordinariate.org.uk/).

## Accommodation data (v3+)

Edit `src/data/accommodations.csv` then run `npm run sync:accommodations`. See `DATA-UPDATING.md`.
