# WebbiOS App User Experience Standard

> **STATUS: `v1.0.0 — OFFICIAL — EFFECTIVE`** *(Adopted by maintainer decision on 2027-01-01. Public-safe.)*

**Goal:** a person who knows one App knows how to use every App. The same task looks the same, sits in the same place and is called by the same word.

**Applies to** every App screen inside the WebbiOS Dashboard: the full page, the App pane beside the chat, and the phone. **Does not apply to** public websites and Themes, or to legacy Apps until they are rebuilt.

**Words used:** *must* = required. *should* = expected, and a different choice is explained in the pull request. Values that Core already defines (colours, sizes, font) are named here, and Core's code remains their single source.

**As-Built and Target:** these rules are the Target for existing Apps and required for new Apps. An existing App adopts them in its next planned interface work. This document orders no release.

## 1. Screens

**UX-01 One frame.**
- Core sets the frame: 1120 px wide and centred, with 1080 px of content inside it. In a smaller window every App shrinks by the same amount. An App sets no page width of its own.
- Core draws no bar above the App. An App with several pages shows its own tabs.
- A page has one vertical scrollbar.

**UX-02 Three kinds of screen.** Every page is one of these, with the same parts in the same places.

| Part | List | Record (view or edit one item) | Settings |
|---|---|---|---|
| Top left | Page title | Link back to the list, then the title and status | Page title |
| Top right | One main button ("Create ..."), then "..." | One main button (the next step), then "..." | None, or Save |
| Second line | Tabs on the left, search on the right, same height | Messages that concern this item | None |
| Body | Rows | Content first, rarely used fields in collapsed groups | Groups separated by lines: label and help on the left, control on the right |
| End | "Load more" | None | None |

- Settings is always the last tab and is called "Settings".
- The title says what is on the page ("Articles", "Orders"). It does not repeat a description of the App.

**UX-03 Where people edit.**
- Up to about six simple fields: a dialog. Anything longer: a Record page. A panel beside the list shows details and quick actions only.
- Every page and every saved item has its own address, which works when opened directly. The browser's Back button works.
- Going back to a list restores its tab, search and position.

## 2. Actions

**UX-04 Buttons.**
- At most one filled main button in an area. Other actions are quiet buttons. Rare ones are in "...".
- A button keeps its colour under the pointer and becomes slightly darker. A main button never turns grey.
- The label is a verb and a thing: "Create order", not "OK" or "Submit".
- While it runs, the button says so and cannot be pressed twice.
- A control the user may not use is hidden. A control that is only unavailable right now is disabled and says why.

**UX-05 Lists.**
- A row shows, in this order: picture (if the kind of item has one), title, one quiet line of facts, status, and "..." for the row's actions. Pressing the row opens the item.
- Use a table only when people compare numbers or columns. On a phone it becomes stacked rows.
- Several items at once: a checkbox on each row. After the first tick, a bar shows "3 selected", "Select all", the actions and "Clear". "Select all" takes only the rows loaded on the screen, and says so. Changing the tab or the search clears the selection. The result is reported per item when some fail.

**UX-06 Search and filters.**
- Search runs while typing, after a pause of about 0.5 seconds and from two characters. The same search is not sent twice in a row. There is no search button. An "x" clears it.
- The placeholder names what can be searched ("Search by name or phone").
- Status filters are tabs when there are up to five, and otherwise a select box.

**UX-07 Long lists** use "Load more". Show a total only when it is already known without counting. The same goes for numbers beside tabs. No page numbers.

**UX-08 Saving.**
- Switches and select boxes save at once and say so. Text fields have a Save button.
- Long writing saves itself and shows its state: "Saving", "Saved 10:42", "Not saved". It saves after a pause of about 3 seconds in typing, only when the text has changed, and at most once every 10 seconds.
- Leaving with unsaved edits always asks first. The App reports them to Core with `reportUnsavedChanges`, so that Core also warns on its own links and before an update.
- When somebody else changed the same item, nobody's text is overwritten. The screen says what happened and keeps what the user typed.

**UX-09 Remove: three different words.**

| Word | Meaning | Where it is found again |
|---|---|---|
| Delete | It was not needed. It leaves every list. | "Deleted ..." in the "..." menu of the list, with "Restore" |
| Archive | No longer in use, but other records refer to it. | The "Archived" filter, with "Restore" |
| Turn off | Stops working now and can be turned on again. | The same list, with the status "Off" |

- Delete must be recoverable. The screen says how long, if there is a limit. If recovery is impossible, the confirmation says so.
- Delete is the last entry of a menu, in red. It is never a main button on a list or a record page.
- An item in public use must be taken down first.

**UX-10 Confirmation.**
- Ask once before deleting, archiving, revoking, cancelling a transaction, or any step that cannot be undone. Before publishing, sending to a customer or spending money, the screen shows exactly what will happen. Ordinary steps do not ask.
- The dialog names the item or the number of items, states the consequence, and says whether it can be undone. The buttons are "Cancel" and the real verb ("Delete 3 articles").
- Never use the browser's own `alert`, `confirm` or `prompt`.

## 3. Messages and states

**UX-11 Messages.**
- Success: a short message at the bottom centre for about 4 seconds. With "Undo" it stays for at least 8 seconds.
- A wrong field: the message is under that field and goes away when it is corrected.
- A failed action: the message stays until the user closes it or tries again. What the user typed is kept.
- A message says what happened and what to do next, in plain words. Technical codes go under "Details".

**UX-12 Every screen has these states,** in the place where the content would be, with the title still visible:

| State | Shows |
|---|---|
| Loading | A quiet placeholder. The page does not jump when the content arrives. |
| Nothing yet | One sentence on what this is for, and the main button |
| No result | "No results for ...", and "Clear search" |
| No permission | What is missing and who can grant it |
| Failed | What failed, and "Try again" |

**UX-13 Status** is a coloured dot and a word, never colour alone.

| Colour | Meaning | Examples |
|---|---|---|
| Grey | Not started or not in use | Draft, Off, Archived |
| Blue | In progress | Inspecting, Creating |
| Amber | Needs a person | Waiting for approval |
| Green | Done or live | Published, Active, Completed |
| Red | Failed or cancelled | Failed, Cancelled |

## 4. Words, dates and numbers

**UX-14 One word for one action.** English is the default, in the order user, instance, `en`. Vietnamese follows this list:

| English | Vietnamese |
|---|---|
| Create ... (new item) / Add ... (into an existing item) | Tạo ... / Thêm ... |
| Save | Lưu |
| Cancel / Close | Hủy / Đóng |
| Delete / Restore / Undo | Xóa / Khôi phục / Hoàn tác |
| Archive / Archived | Lưu trữ / Đã lưu trữ |
| Turn on / Turn off | Bật / Tắt |
| Publish / Unpublish | Đăng / Gỡ |
| Draft / Waiting for approval / Published | Nháp / Chờ duyệt / Đã đăng |
| Load more / Try again | Xem thêm / Thử lại |
| Settings / Details | Cài đặt / Chi tiết |
| Loading... | Đang tải... |

- Dates use `host.formatDate` and money uses `host.formatCurrency`. Never cut text out of a stored time, because it is not in the user's time zone.
- People appear by name. A raw identifier is never shown as a name, and nobody is asked to type one.

## 5. Look

**UX-15 Core's look, not the App's own.**
- Colours come only from Core's `--ws-*` variables in `apps/dashboard/src/index.css`. An App uses no variable that Core does not define, and no colour, font or shadow of its own. Drawings, charts and previews of the user's content are exempt.
- The font is the one of the page. The title of a page is 24 px and the title of a section is 16 px, both at weight 500. Text is 14 px.
- Buttons, inputs, search, select boxes and tab groups are 28 px high. The large sign-in and dialog form sizes of `@webbios/ui` stay as they are.
- Corners: 8 px for controls, 13 px for menus and cards, 16 px for dialogs.
- Tabs are one segmented group. Underlined tabs are not used.
- Icons are Lucide, in Core's size and stroke. One function has one icon everywhere. An icon without text has a name for screen readers and a tooltip.
- Light and dark mode both work.

**UX-16 Phone, keyboard and reading.**
- Works from 380 px wide, without sideways scrolling of the page. Touch targets are at least 42 px and input text is 16 px on touch screens.
- Everything works with the keyboard, with a visible focus. A dialog keeps the focus inside, Esc closes only the top layer, and the focus returns to where it was.
- Text has a contrast of at least 4.5:1 in both modes.

## 6. AI inside an App

**UX-17 AI proposes, a person applies.**
- An AI action uses the same `Sparkles` icon everywhere and says what it will produce.
- The result is shown as a proposal, with "Use this" and "Discard". It never silently replaces what a person wrote.
- While it runs, the user can stop it and continue working.
- Every essential task also works without AI.

## 7. Exceptions and checks

**UX-18 Exceptions.**
- A specialist editor (for example a long article or a video) may design its own working area. Its header, buttons, saving, deletion, messages and words still follow this standard.
- Any other exception is written in section 6 of the App's `PRODUCT_SPECIFICATION.md`, with the reason, and is approved by the maintainer before it is built.
- When a new kind of screen is needed, this standard is extended first. The App does not invent its own.

**How conformance is kept.** Three parts, and the last two are `Target`, not built yet:
1. This standard, linked from the App guide and its Definition of Done.
2. One shared source of App screen components, built into every App. An App does not copy or restyle them.
3. Automatic checks in pull requests and in the release packager. They refuse: a `--ws-*` name that Core does not define, a colour or font of the App's own, browser dialogs, a stored time cut as text, and a content width different from UX-01 in a real browser.

**Before an App interface is accepted,** its report shows each kind of screen at 1440 px and 390 px, light and dark, `vi` and `en`, the five states of UX-12, and a list of every rule the App does not meet and why.
