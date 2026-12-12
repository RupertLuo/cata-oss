# Scholarly source provider protocols

Use these services for discovery and identity/version reconciliation. Provider
metadata is not the original argument, method, result or data supporting a
claim. Follow each service's current official usage rules, authentication and
response headers at execution time; do not assume a hard-coded throughput.

## arXiv

Use the official [API manual](https://info.arxiv.org/help/api/user-manual.html)
and `https://export.arxiv.org/api/query`. Search with documented field prefixes
or retrieve known identifiers with `id_list`. Preserve the full arXiv ID and
version suffix, submitted/updated dates, title, authors, categories and DOI or
journal reference when present. Compare normalized title/authors before merging
a preprint with a published work; keep both when version differences matter.
Respect the official request-delay and connection guidance. An empty feed means
no result for that query, not that the work cannot exist elsewhere.

## Chinese literature

Preserve the original Chinese title, authors, journal/conference, year, volume,
issue, pages, DOI and provider record. Resolve a DOI through the registration
record and compare the Chinese title and author identity; punctuation or script
normalization may differ, but a substantive title mismatch stays unresolved.
Use permitted CNKI, Wanfang, VIP, ISTIC or institutional access without bypassing
access controls. For biomedical discovery, PubMed may help identify a record,
but it does not prove the full Chinese original was read. `unmatched` means the
searched service did not establish a match; it does not mean nonexistence.

## Crossref

Use the official [REST API](https://www.crossref.org/documentation/retrieve-metadata/rest-api/),
especially `/works/{doi}` for a known DOI and `/works?query.title=...` for
candidate discovery. Preserve canonical DOI, title, authors, container,
publisher, issued/online/updated dates, type, relation and update/retraction
signals. Compare title and authors before accepting a DOI match. Respect current
rate-limit headers and retry guidance; `429` is throttling, not not-found.

## OpenAlex

Use the current [OpenAlex API documentation](https://help.openalex.org/) to get
a work by stable OpenAlex ID or DOI and to search candidates. Preserve OpenAlex
ID, DOI, title, authorships, source, publication dates/types, cited-work links
and retraction status returned by the service. Compare DOI, normalized title,
authors and version context before merging records. Follow the current
authentication, budget and pagination documentation rather than assuming prior
limits.

## Semantic Scholar

Use the official [Academic Graph API](https://api.semanticscholar.org/api-docs/graph)
for paper lookup, search, batch lookup and citation/reference discovery. Request
only fields needed for the question and preserve stable paper ID, external IDs,
title, authors, venue, year, publication date/types and citation relationships.
Use an available API key when authorized; on `429`, slow down and follow current
guidance. Citation counts and recommendations help discovery but do not establish
quality or claim support.

## Shared match and failure semantics

Normalize identifiers, whitespace and case only for comparison; keep original
values. A candidate is `matched` only when identifier and/or title-author-version
evidence supports the same work. Keep an ambiguity instead of choosing the most
convenient candidate.

Record one of these outcomes with provider, request/query, time and response
context:

- `matched`: identity established, with the fields used;
- `unmatched`: request succeeded but no candidate met the identity test;
- `ambiguous`: multiple or conflicting candidates remain;
- `not_found`: the provider explicitly reports the requested identifier absent;
- `no_access`: authentication or entitlement prevents the needed response;
- `throttled`: the provider requests slower or later access;
- `transport_failure`: network/service failure leaves the result unknown; or
- `malformed_response`: returned content cannot support a safe interpretation.

Only `matched` identifies a record. None of these states proves that the original
was read or that it supports a claim; pass selected records to Source
Verification with an original locator.
