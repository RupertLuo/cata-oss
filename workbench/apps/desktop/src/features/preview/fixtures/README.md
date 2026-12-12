# Financial model fixture

`financial-model.xlsx` is the unchanged synthetic model produced from the Cata Office financial baseline template (`catalyst-codex-private/target/finance-tools/cata-office-baseline/outputs/model.xlsx`). It contains Inputs, Calc, Summary, Checks, and Sources sheets, with no customer data.

The original formula cells have no cached results. Keep that absence: the readonly preview must preserve the formulas and report a missing cache, rather than interpret SheetJS stub values as calculated zero. Tests add separate numeric/cached-formula cases in memory.
