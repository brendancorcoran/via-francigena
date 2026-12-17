# Route data attribution

Walking route geometry is derived from OpenStreetMap Via Francigena hiking relations
and is © OpenStreetMap contributors, available under the
[Open Database License (ODbL)](https://opendatacommons.org/licenses/odbl/).

Relations used (north → south):

- 124582 Switzerland
- 2458709 Valle d'Aosta
- 1471008 Piemonte
- 2452848 Lombardia
- 1471005 Emilia-Romagna
- 334891 Liguria
- 12554842 Toscana
- 6201614 Lazio

Stage points and distances follow the European Association of the Vie Francigene
(EAVF), checked against SwitzerlandMobility route 70 in Switzerland.

Elevation samples for profiles were retrieved at build time from
[OpenTopoData](https://www.opentopodata.org/) (SRTM30m).

Geographic region polygons on the Route map are simplified from
[Eurostat GISCO NUTS 2021](https://ec.europa.eu/eurostat/web/gisco/geodata/statistical-units/territorial-units-statistics)
(Nuts2json 1:10M, EPSG:4326), © Eurostat, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
Switzerland is Vaud + Valais (NUTS-3 CH011 / CH012); Italian fills are NUTS-2
Valle d'Aosta, Piemonte, Lombardia, Emilia-Romagna, Liguria, Toscana, and Lazio.

Basemap tiles: OpenFreeMap (vector) with Natural Earth shaded relief; OpenTopoMap
(CC-BY-SA) as the outdoor layer; AWS Terrain Tiles (Terrarium) for hill shading.

Places to stay are drawn from EAVF lists, OpenStreetMap, and the stays’ own
websites. Landmark photographs are from Wikimedia Commons (see Photo credits).
