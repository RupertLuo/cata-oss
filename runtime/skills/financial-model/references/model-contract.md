# Financial model contract

## Architecture by model type

Use only the schedules required by the request, while keeping the dependency direction explicit.

| Model | Minimum architecture |
| --- | --- |
| Operating forecast | Assumptions, historicals, operating drivers, forecast output, checks |
| DCF | Operating forecast, unlevered free cash flow, WACC, terminal value, enterprise-to-equity bridge, sensitivity, checks |
| Three-statement | Income statement, balance sheet, cash flow statement, working capital, fixed assets, debt, equity/retained earnings, checks |
| LBO | Sources and uses, operating case, debt schedule, cash sweep, exit assumptions, sponsor returns, sensitivity, checks |
| Merger / accretion-dilution | Buyer and target forecasts, consideration and financing, purchase accounting, pro forma shares/debt, EPS bridge, sensitivity, checks |

For combined models, share one assumptions and period system rather than duplicating inputs across modules.

## Formula contract

- A source fact or explicit assumption may be hardcoded in a labeled input cell.
- Every transformation, subtotal, ratio, forecast, valuation, and return must be a formula referencing cells.
- Material constants inside formulas are forbidden; zero, one, and explicit calendar conversions are acceptable where their meaning is obvious.
- Cross-sheet links must point in one direction through the model dependency graph. Summary sheets consume model outputs and never feed them.
- Use named ranges sparingly. Names must be unique, stable, and understandable without opening the builder script.
- External workbook links are forbidden unless the user explicitly requires them and the Sources sheet documents each one.

## Required checks

Apply the checks relevant to the selected architecture:

- Balance sheet assets equal liabilities plus equity.
- Cash-flow movement reconciles opening and closing cash.
- Retained earnings rolls forward through net income and distributions.
- Sources equal uses.
- Debt opening balance, draws, repayments, cash sweep, interest, and closing balance reconcile.
- Enterprise value bridges to equity value using dated debt, cash, minority interest, and other adjustments.
- Per-share outputs reconcile to equity value and diluted shares.
- Sensitivity output changes when its row and column assumptions change.
- No formula contains or displays a known Excel error token.

Checks must be visible, formula-driven, and summarized in one Checks area or sheet. Failed checks cannot be formatted as passing.

Run the deterministic topology check after the generic `xlsx` validator. Repeat an option for every Sheet assigned to that role:

```text
python scripts/validate_model.py --input MODEL.xlsx \
  --inputs Assumptions --calc "Operating Model" --calc DCF \
  --outputs Summary --checks Checks
```

The command checks real workbook bytes, role membership, formula counts, numeric hardcodes on calculation Sheets, formula error tokens, cross-Sheet dependencies, and undeclared cycles. Named-range dependencies may produce warnings because the check deliberately avoids pretending to be a full Excel calculation engine; review those warnings against the workbook's defined names.

## Review sequence

1. Confirm scope, periods, units, and source facts.
2. Confirm assumptions and scenario definitions.
3. Review operating drivers and statement/schedule tie-outs.
4. Review valuation or returns bridge.
5. Review sensitivities and edge cases.
6. Recalculate, run structural validation, inspect visible sheets, and freeze the final artifact hash/path.
