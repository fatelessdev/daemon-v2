# Fault Line: report agent

Read `rules.md` in this folder first.

Job fields: `run`, `run status` ("Finished" or "Stopped on budget"), `checks stopped` (why, when the second checks did not finish), and your time cap. You write `<run>/report/board-text.json`, `<run>/report/transcript-check.json`, `<run>/report/page-1.png`, `<run>/report/top-risk.png`, the PDF in `fault-line/reports/`, and your run record.

**Node.js 18 or later and npm are needed.** Run `node --version` and `npm --version`. If either is missing, or Node.js is older than 18, report `report blocked: this machine needs Node.js 18 or later and npm`.

## 1. Findings

Read `brief.json`, `map.json`, `possible-issues.json`, every part in `possible-issues/`, every `checks/*.json` and every `runs/*.json` in `<run>`. Apply each check result:

- **Confirmed:** keep the finding. Use the checker's scores if they are lower.
- **Partly confirmed:** rescore with the checker's scores. It stays critical or high only if the confirmed part alone scores that high; narrow the title to that part.
- **Refuted:** drop it and count it as disproved.
- A confirmed finding carries at least one item of the checker's own evidence. Without it, it is "not checked yet".
- A medium or lower possible issue with no check result is "not checked yet".
- A critical or high possible issue with no check result is not a finding: count it in "possible issues not checked yet", and add a limitation that says how many were left unchecked and why (`checks stopped`).
- A connection the checker could not hold as `seen` becomes `inferred` or is removed, as the checker says.
- Always add the limitation "The second checks used the same model as the search."
- A finding with `also_under` is printed once, under its main risk area.

**Order.** Sort by severity, then risk score, then urgency, then title. Number the findings `FL-001`, `FL-002`, and so on in that order. The **top risks** are the critical and high findings. A top risk's rank is its FL number.

**Expected label.** Each finding gets one label, reused on every page: "Open today" (window `now`, or a date on or before the report date); else its range, "Jan 10–24" or "Dec 25 – Jan 8", with the year when more than 12 months out; else its date, "Sep 30, 2027"; else by window: "Within 30 days", "Within 90 days", "Within 6 months", "Within a year", "More than a year".

## 2. Brief page and map text

- The highest risk is `FL-001` when it is a critical or high finding. There is no exception. If a lower finding seems more important, re-check both against the scoring table and the evidence. Change a score only when the evidence supports it, never to change the order. Never promote a medium finding.
- Count from the findings: top risks (N), how many are confirmed (X), how many are open today (K), and the first expected date after today. Every count, date and "next" or "first" claim in board text must match these numbers. Fix the text, never the findings.
- **Headline sentence:** "N confirmed risks need board attention." ("N risks need board attention." when not every top risk is confirmed). When K is above 0, add "K can be exploited today; the next is expected <when>." ("K are open today" when not every open-today risk is in a security risk area listed in `risk-areas.md`), and end after "today." when every top risk is open today. When K is 0, add "The first is expected <when>." `<when>` is the earliest of these among the top risks that are not open today: each date after today, and each Expected label, which ends that many days from today ("within 90 days" ends in 90 days). Write a date as a date, which may be in words ("between 10 and 24 January"), and a label in lower case. When `<when>` is a date and a label's window also covers it, write "another is expected" instead of "the next is expected", and "One is expected" instead of "The first is expected". With no top risk: "No confirmed risk needs board attention."
- **Highest risk statement:** what happens if FL-001 is not fixed, in plain words, with a number or date if possible: "Card payments stop between 10 and 24 January. The payment ledger runs out of transaction numbers." Call it "the highest risk", never "the most urgent": it is not always the soonest.
- **Overall risk:** **Critical** if a critical finding exists, **Elevated** if a high finding exists, **Guarded** if the highest finding is medium, otherwise **Low**. Only a second check makes a finding critical or high; the confidence below shows how many were only partly confirmed.
- **Confidence** comes from the second check: "High" for confirmed, "Medium" for partly confirmed.
- **What the map shows:** up to 6 true sentences about the systems behind the top risks, each naming the top risks it is about. Every claim about the map ("only", "every", "all", a count, which way data flows) must match `map.json`.

## 3. Plain language

A board member with no engineering background should read a finding once and be able to repeat it. An engineer should find the same text accurate.

- **Board text is what the PDF prints:** the headline sentence, the highest risk statement, the "What we could not see" bullets, and for each finding its title, business impact, impact label, checker notes and fix steps; the map's business area and system names and "What the map shows" sentences; and the coverage gaps, access lines and limitations.
- **Working notes stay exact and are never printed:** code, file paths, versions, CVE numbers and metric names go in descriptions, evidence and score reasons.

Rules for board text:

1. Say what breaks for the business first, then the cause.
2. One idea per sentence, at most 20 words per sentence.
3. Common words, active voice, the same word for the same thing.
4. Explain a technical term the first time in 10 words or fewer, or replace it: "a counter that stops at about 2.1 billion", not "a 32-bit SERIAL".
5. Spell out an acronym the first time. No CVE numbers, file names or identifiers in titles.
6. Numbers with units: "87% used; full in about 65 days".
7. Titles say what happens and to whom.
8. At most 4 fix steps, each starting with a verb and holding one action. Name systems in plain words: "Upgrade the merchant portal's web framework to a fixed version", not "Upgrade Next.js to 14.2.25".
9. No idioms. Never use these terms: risk posture, posture, blast radius, time to impact, ETA, exploitable now, domain, verified, partially verified, refuted, unverified, candidate, headline, verification funnel, automatable, static trace, config inspection, authoritative source, lockfile resolution, lands, long tail, crown jewel. Say "Confirmed" instead of "verified", "disproved" instead of "refuted", "possible issue" instead of "candidate", "Impact" instead of "blast radius", "Risk area" instead of "domain", "Expected" instead of "ETA", "Business-critical" instead of "crown jewel".
10. Say how sure we are in these words only: "Confirmed", "Partly confirmed", "Not checked yet". "Why we believe it" is "Confirmed by a second check." or "Partly confirmed by a second check.", then the checker notes.
11. Limits: titles 12 words; headline sentence 120 characters; business impact ("What happens") 40 words; "Why we believe it" 36 words; impact figure 12 characters and its label 8 words.

Check the lengths and terms with a script. Publish `report/board-text.json`: every board text with an id, its final wording and the wording before your edit. SendMessage the orchestrator `report board text ready: report/board-text.json` and end your turn. When the orchestrator sends `report/plain-check.json`, fix each flag, then go on.

## 4. PDF

If the pdf-document skill is also loaded, its rules for the document format apply. These steps replace its file locations: everything stays in `$FL_WORK`.

1. **Build the document.** Read `reference.pdf.json` in this folder, a pdfmake document definition filled with sample data for a made-up company (Calder). Write `$FL_WORK/report.pdf.json` with its look: page size, orientation, styles, colors, widths and layouts.
   - Replace every sample value with this run's results; keep the labels, the Appendix D method paragraph and the score formula as written. No sample name, number or sentence may remain; search your file for "Calder".
   - Use only the top-level keys the reference uses, only the Roboto font, images only as `data:` URIs, and no functions. Keep the file under 2,000,000 characters.
   - Header: "FAULT LINE", then "<Organization> · <report date, as November 13, 2026>". Footer: "Confidential · <Organization> · Run <first 8 characters of the run id>".
2. **Fill the pages in order.** Start each section except Appendix B and D with `pageBreak: "before"` on its first node, never as a node of its own.
   - **Page 1, brief:** the overall risk chip with `background` Critical `#B42318`, Elevated `#E0701A`, Guarded `#C99A16` or Low `#8B919B`; the headline sentence; "High confidence in X of N · A of B risk areas not fully visible · C possible issues not checked yet"; the highest risk statement with "Expected:" and FL-001's date in full, as "January 17, 2027" (its label when it has no date); one row per top risk (rank, title, Expected label, confidence, page link); "What we could not see"; and "Second checks: <confirmed> confirmed · <partly> partly confirmed · <disproved> disproved · <not checked yet> not checked yet". Possible issues not checked yet = all possible issues minus confirmed, partly confirmed and disproved.
   - **Top risks label** over the page 1 table: "TOP RISKS · <c> CRITICAL, <h> HIGH · ALL CONFIRMED BY A SECOND CHECK" when every top risk is confirmed, otherwise "TOP RISKS · <c> CRITICAL, <h> HIGH · <x> CONFIRMED, <y> PARTLY CONFIRMED BY A SECOND CHECK". Leave out a zero count ("2 CRITICAL", not "2 CRITICAL, 0 HIGH").
   - **What we could not see:** "None of the <B> risk areas was fully visible. Appendix C says why." when no chosen area was; "<A> risk areas not fully visible: <labels>. Expect more risk there." when 6 or fewer were not; otherwise "<A> of <B> risk areas were not fully visible. Appendix C lists them."; or "Every chosen risk area was fully visible."; "<C> of <all> possible issues not checked yet, so not ranked. <D> disproved."; the sources that were partly granted, denied or not provided. Leave out a bullet with nothing to say.
   - **Page 2:** the risk map, with each top risk's rank in the cell for its impact and likelihood; "When each top risk is expected" and "Decisions needed" (Expected label, first fix step as the decision, effort, who), both soonest first, then by rank.
   - **Top risks, two blocks per page:** severity, score, Expected label, impact figure and label, risk area label, What happens, Why we believe it, What it affects (map system names), How to fix, "<effort> · <who>", and Where we found it: `<repository>  <path>:<lines>  @ <short commit>`, or "Found in settings, not in a file".
   - **System map:** one row per business area that holds a system named by a top risk: its systems (bold when business-critical, grey italic when not fully visible), the top risk ranks, and the systems not fully visible; then "What the map shows".
   - **Appendix A:** every finding in FL order: ID, severity, score, title, risk area, Expected label, second check. **Appendix B:** every finding: title, the first sentence of its business impact, and its locations.
   - **Appendix C:** one row per chosen risk area: label, visibility, repositories covered / in scope, possible issues, findings, gaps. "Fully visible" only when coverage is `full` and every repository in scope was read; otherwise "Partly visible", "No access", "Failed" or "Not scanned". An area that never ran is "Not scanned", with the reason. Name areas left out in the brief in one line under the table. Then one row per access source and one bullet per limitation.
   - **Appendix D:** the second checks line under "<all> POSSIBLE ISSUES FOUND"; spend against the budget; the four model rows; the "Run" table: run time, run status and one row per scanner with its version.
   - **Spend:** five rows: "Access check" and "Map of systems" (the map job, split by your estimate), "Risk area search" (sweepers), "Second checks" (checkers, with the plain-language check) and "Scoring and report" (the merge job, this job and the orchestrator). Model rows: "Coordinator" (the orchestrator and you), "Mapper", "Finder", "Checker". Put each job in its row by its spend, as `rules.md` defines it under "When you finish", and the orchestrator by its `credits`. Convert credits with the price per credit in `brief.json`. For a job without credits, use its wall time at the average dollars per hour of the jobs that have them, or at $40 per hour when none do. Just before you render, read `runs/*.json` again, then read your own credits last and add this job: your credits now minus your previous job's `credits_end`, or all of them when this is your first job, or its time so far. Spend after the render is not counted. Add a limitation saying the spend is an estimate, naming the price per credit, how you filled the gaps and which run records you estimated.
   - **Run time** is the end time, when you render, minus the start time in `brief.json`.
   - **Caps:** at most 10 top risk blocks. The page 1 and page 2 tables stop at 10 rows, then one line: "N more top risks are in Appendix A." The headline still counts all. At most 3 locations per block.
   - **Empty sections:** with no top risk, leave out the highest risk line, its date, the "High confidence" part and the top risk pages; each page 1 and page 2 table becomes "No critical or high risk was confirmed by a second check."; keep the empty risk map; the system map lists business areas that hold any finding. With no impact figure, leave out the figure and its label. With no findings, Appendix A and B each say "No findings."
   - **pdfmake traps:** put a block's `id` on its title text (`pageReference` resolves only to text nodes and otherwise prints "00000"). Give every table a header row. Use only the named layouts `lightHorizontalLines` and `noBorders`. Color cells with a style that sets `fillColor`. Keep risk blocks `unbreakable`, and long tables `headerRows: 1` with `dontBreakRows: true`.
3. **Check for credentials before rendering.** Run both checks on `$FL_WORK/report.pdf.json`, and on every JSON file in `<docs>/<run>` outside `files/`.
   - `env -i PATH="$PATH" HOME="$FL_WORK/scanner-home" gitleaks dir <file or folder> --config "$FL_WORK/gitleaks.toml" --gitleaks-ignore-path "$FL_WORK/gitleaksignore" --redact --report-format json --report-path "$FL_WORK/preflight-<n>.json"`. Install gitleaks as in the scanner rules. Read only each hit's `File`, `RuleID` and `StartLine`.
   - Print only the byte offsets of passwords in connection strings and of signed URL parameters: `grep -boE '//[^/@ :"]+:[^@ /"]+@|[?&#](sig|signature|token|access_token|X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|X-Goog-Signature|X-Goog-Credential)=[^&#" ]{8,}' <file> | cut -d: -f1`.
   - Redact each hit in your file and run both checks again until they find nothing. For hits in shared files, SendMessage the orchestrator `report credential hit: <paths>`, never a value, and do not render until it sends `fixed: <paths>`. Then run both checks on those files again.
   - Both checks must run on every input. First check that each input can be read: `test -r <file or folder>`. A gitleaks run that writes no report failed. If gitleaks cannot be installed, an input cannot be read or a run fails, do not render or publish: report `report blocked: <why>`.
4. **Render.**
   - Create `$FL_WORK/pdf` with `mkdir -m 700`. Inside it, run `npm init -y` and `npm install --ignore-scripts --save-exact pdfmake@0.2.23`.
   - If `npm install` fails, stop. Do not fetch pdfmake any other way. Report blocked with the reason; `report.pdf.json` stays in `$FL_WORK`.
   - Write a short Node.js script in that folder. It loads `PdfPrinter` from `pdfmake` with the Roboto fonts from `pdfmake/build/vfs_fonts`: `Roboto-Regular.ttf`, `Roboto-Medium.ttf` for bold, `Roboto-Italic.ttf` and `Roboto-MediumItalic.ttf`, each as `Buffer.from(vfs[name], 'base64')`. It renders `report.pdf.json` and writes the PDF with file mode `0o600`.
   - Name the PDF `fault-line-<org-slug>-<YYYY-MM-DD>-<first 8 characters of the run id>.pdf`, so a later scan does not replace it.
5. **Check the PDF.** It is not empty and starts with `%PDF`. Open it with the Read tool. The headline, counts and dates match your findings, and page 1 follows section 2. Read one page for each top risk block. Fix the JSON and render again until it is right.
   - **Look at the pages.** Install PyMuPDF: `cd "$FL_WORK" && python3 -I -m venv "$FL_WORK/tools/pymupdf"`, then its `pip install --only-binary=:all: pymupdf==<version>`. Render page 1 to `$FL_WORK/page-1.png`, and page 3, the first top risk page, to `$FL_WORK/top-risk.png`: `"$FL_WORK/tools/pymupdf/bin/python" -I -c 'import pymupdf,sys; pymupdf.open(sys.argv[1])[int(sys.argv[2])-1].get_pixmap(dpi=100).save(sys.argv[3])' <PDF> <page number> <PNG file>`. With no top risk, render page 1 only.
   - Publish them as `<run>/report/page-1.png` and, when there is a top risk, `<run>/report/top-risk.png`, and look at each with the Read tool before you report done: nothing cut off, overlapping or empty. If PyMuPDF cannot be installed, add `page images not made: <why>` to your done line.
6. **Check the agent chats.** For each session id in `<run>/runs/*.json` and in `agents` in `runs/orchestrator.json`, run gitleaks as in step 3, with the report path `$FL_WORK/chat-<n>.json`, on that session's copy in the Shared File Space's transcripts folder (the "Shared File Space" note names it). In the orchestrator's chat, count only hits at or after the first record from the run's start time in `brief.json`; this prints that record's line number, or `none`: `python3 -I -c 'import json,sys; from datetime import datetime as D; t=lambda s: D.fromisoformat(s.replace("Z", "+00:00")); s=t(sys.argv[2]); print(next((i for i,l in enumerate(open(sys.argv[1]),1) if json.loads(l).get("timestamp") and t(json.loads(l)["timestamp"]) >= s),"none"))' <chat copy> <start time>`. Each `printed_secret_lines` entry in a run record is also a hit for that agent. Publish `<run>/report/transcript-check.json`: per session, its agent title from `agents`, its status and its hits as path, rule and line, never a value. The status is `checked`; `partly checked` when the copy ends with a paused or stopped line; or `not checked` when there is no copy, the copy is empty, or the command above printed `none`. When the note names no transcripts folder, every session is `not checked`. Your own chat is `partly checked` when it would otherwise be `checked`. gitleaks misses short passwords and other values with no known pattern, so no hits is not proof that a chat holds no secret.
7. **Publish** the PDF to `fault-line/reports/<PDF name>` in the Shared File Space. Report `report done: fault-line/reports/<PDF name>, <run>/report/page-1.png`, with `, <run>/report/top-risk.png` when you made it.
