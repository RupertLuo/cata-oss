# Component licensing map

This monorepo contains components with different provenance and licensing boundaries. This file is a map; it is not a replacement license for every file in the repository.

## GenOffice office engine

The `office-engine/` component is governed by its retained Apache-2.0 license and applicable third-party notices. The authoritative license text is [`office-engine/LICENSE`](office-engine/LICENSE). The GenOffice and Genspark names and logos remain subject to the trademark statement in [`office-engine/README.md`](office-engine/README.md).

## Editor SDK compatibility component

The Editor SDK compatibility component under `editor-sdk/` is a compatible reimplementation of the Cata Office editor service protocol. It is **not** implicitly relicensed under Apache-2.0 by this root file, by the GenOffice import, or by aggregation in this monorepo. No additional license grant for that component is made here.

Before distributing or using the compatibility component outside this repository, obtain the license or authorization appropriate to that use and preserve the provenance statements in its source and documentation.

## Third-party materials

Subdirectories may contain their own licenses and notices for dependencies, fonts, and test fixtures. Those retained terms continue to apply. See [`NOTICE`](NOTICE) for import and provenance information.
