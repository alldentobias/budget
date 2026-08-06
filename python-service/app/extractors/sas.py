"""
SAS Mastercard Extractor
Handles the Excel export (Transaksjoner.xlsx) from the SAS Mastercard.

The export has no clean header: it interleaves section headers, repeated
"Dato Bokført Spesifikasjon ..." header rows, "Valutakurs:" note rows,
"Totalbeløp"/"Saldo hendelser" summary rows, and card/name rows. Real
transaction rows are the only ones with a parseable date in the Dato column
and a numeric amount in the Beløp column, so we filter on that.

Columns (by position): Dato, Bokført, Spesifikasjon, Sted, Valuta, Utl. beløp, Beløp
Beløp is in NOK and positive for expenses (credit card charges).

All amounts are returned in minor units (øre).
"""

import io

import pandas as pd

from app.extractors import register_extractor
from app.extractors.norwegian_banks import parse_date, to_minor_units
from app.schemas import ExtractedTransaction

_DATO, _SPESIFIKASJON, _BELOP = 0, 2, 6


@register_extractor(
    name="sas_mastercard",
    description="SAS Mastercard (Transaksjoner.xlsx)",
    formats=["xlsx", "xls"],
)
def extract_sas_mastercard(file_content: bytes, filename: str) -> list[ExtractedTransaction]:
    df = pd.read_excel(io.BytesIO(file_content), header=None)

    # Keep only real transaction rows: a valid date in Dato and a numeric Beløp.
    # ponytail: positional columns; the export layout is fixed. Revisit if SAS changes it.
    dates = pd.to_datetime(df[_DATO], format="mixed", errors="coerce")
    amounts = pd.to_numeric(df[_BELOP], errors="coerce")
    mask = dates.notna() & amounts.notna()

    transactions = []
    for idx in df.index[mask]:
        row = df.loc[idx]
        transactions.append(
            ExtractedTransaction(
                date=parse_date(dates[idx].to_pydatetime()),
                title=str(row[_SPESIFIKASJON]).strip(),
                amount=to_minor_units(float(amounts[idx])),
                source="SAS Mastercard",
                raw_data=row.to_json(),
            )
        )

    return transactions
