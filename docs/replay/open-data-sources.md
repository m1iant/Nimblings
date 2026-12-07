# Open data used by scenarios

The seed files of the Async Book Desk and Offline Release Audit scenarios are
derived from public data. Regenerate them offline with Bun and a Python 3 built
for the machine's native architecture:

```sh
bun src/test/tooling/replay/openData/generateOpenData.ts \
  --raw artifacts/real-open-data/raw --python <path to python3>
```

Add `--fetch` to download public source files. Book downloads use the [PGLAF mirror](https://gutenberg.pglaf.org/), `cache/epub/<id>/pg<id>.txt`. Original downloads remain ignored scratch, never recording inputs. Regeneration verifies title, author and ebook number against each actual file header before changing either Scenario; both inputs must pass all gates before either is written.

| Book / author | Ebook ID | First publication year / Wikidata | Original prose characters |
| --- | ---: | --- | ---: |
| Pride and Prejudice / Jane Austen | 1342 | 1813 / Q170583 | 6,027 |
| Frankenstein / Mary Wollstonecraft Shelley | 84 | 1818 / Q150827 | 6,006 |
| Moby-Dick / Herman Melville | 2701 | 1851 / Q174596 | 5,331 |
| Alice's Adventures in Wonderland / Lewis Carroll | 11 | 1865 / Q92640 | 5,830 |
| A Tale of Two Cities / Charles Dickens | 98 | 1859 / Q308918 | 5,796 |
| Dracula / Bram Stoker | 345 | 1897 / Q41542 | 5,922 |
| The Time Machine / H. G. Wells | 35 | 1895 / Q627333 | 6,048 |
| Treasure Island / Robert Louis Stevenson | 120 | 1883 / Q185118 | 5,971 |
| The Odyssey / Homer; translated by Samuel Butler | 1727 | **1900, Butler translation** / Q15628440 | 5,930 |
| Middlemarch / George Eliot | 145 | 1871 / Q313129 | 6,283 |

Each book is identified at `https://www.gutenberg.org/ebooks/<id>`; dates were checked against [Wikidata](https://www.wikidata.org/) P577 (CC0). Years refer to the work's first book publication, not the digitized edition; Odyssey uses this English translation's publication, not an invented ancient publication year. Extracts start at the first chapter's actual prose (Book I for Odyssey), skip contents, editorial introductions and epigraphs, then stop at the paragraph boundary nearest 6,000 characters. The source wording and paragraph breaks remain intact, with LF line endings. These public-domain texts are distributed without the provider's name, wrapper or license text, following its [permissions guidance](https://www.gutenberg.org/policy/permission.html). The hard gate rejects that name anywhere in a seed.

Audit: **Chen, D. (2015). Online Retail [Dataset]. UCI Machine Learning Repository. [DOI 10.24432/C5BW33](https://doi.org/10.24432/C5BW33)**, [dataset 352](https://archive.ics.uci.edu/dataset/352/online-retail), [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). From the official `Online Retail.xlsx` (541,909 transactions), select all invoice rows for the 70 fixed stock codes in `open-data/books.ts`; no date/country filter or invented rows. `data/SOURCE.md` repeats attribution, every selected code and the transformations. Catalog keeps distinct original prices; descriptions keep distinct original strings including blanks/case/whitespace; movements aggregate signed quantities by code and country. C-prefixed invoices contribute `-Quantity` to returned; others contribute signed Quantity to sold; net=sold-returned. Customer identifiers and invoice/date columns are omitted. No injections. Natural-code counts: multiple prices 35, zero price 20, non-product 1, negative net 2, missing description 17, multiple descriptions 20. The retail archive was retrieved again and matched (SHA-256 `f5385cbb54bbebf7196389109c6b0621faab0c304e3702548165e71c84aede8b`). All 3,756 original transactions for these codes are retained.

Selection: keep 35 codes meeting existing review rules and select 35 codes with exactly one original positive price, exactly one nonblank description, valid product-code syntax and nonnegative aggregate net. No transaction-level exclusions or value repairs. These are the selected codes (case-sensitive):

`10002`, `10080`, `10120`, `10124A`, `10124G`, `10125`, `10133`, `10135`, `11001`, `15030`, `15034`, `15039`, `15044A`, `15044B`, `15044C`, `15044D`, `15056bl`, `15056n`, `15056p`, `15058A`, `15058B`, `15058C`, `15060B`, `15060b`, `16008`, `16010`, `16011`, `16012`, `16014`, `16015`, `16016`, `16020C`, `16033`, `16043`, `16045`, `16046`, `16048`, `16049`, `16052`, `16161G`, `16161M`, `16169M`, `16169N`, `16202A`, `16206B`, `17001`, `17028J`, `17084A`, `17084J`, `17164B`, `17174`, `17191A`, `18098c`, `20678`, `20695`, `20697`, `20698`, `20836`, `20845`, `20848`, `20861`, `20871`, `20935`, `21034`, `21268`, `21280`, `21289`, `21310`, `22769`, `D`.

Report expectations computed offline from the original XLSX, independently of generator/browser acceptance: **70 total, 35 flagged, 35 clean**. All → With issues only → All must show **70 → 35 → 70** exact SKU sets. There are **72 findings**: catalog 56 (35 multiple prices, 20 nonpositive prices, 1 non-product code), movements 2 (negative net), descriptions 14 (6 missing, 8 multiple descriptions among codes with France/Germany movements). The by-source filter shows 56, 2 or 14 rows out of 72. Historical price variation is this audit's review criterion, not a claim that the retailer's data is wrong. Per-country totals replace per-category totals; the source has no category column.

To regenerate only this audit from an existing official archive, add `--audit-only --date <YYYY-MM-DD>`; this neither needs book downloads nor rewrites the book scenario. The default mode still validates both Scenarios before writing either.

Hard gates: each seed ≤64 KiB, each scenario.json ≤256 KiB, ten paragraph-bounded book beginnings, audit attribution and all natural issue minima, and a mix of flagged and clean audit codes. Generator and independent report acceptance share only CSV syntax, not issue calculations. Offline small-fixture tests cover original values, quoted CSV, malformed source identity, paragraph selection and every delivery gate.
