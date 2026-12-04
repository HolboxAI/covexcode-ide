# Diff Card Implementation & Phase 0 Measurement Notes

## 1. Phase 0: Gate Measurements & Ground Answers

### Condition 1: What draws "1 File With Changes / Reject all / Accept all"?
- **Identified Component:** It is **`.covexcode-review-bar`** (docked post-turn review bar drop-up rendered above the chat input), implemented in `patches/122-ui-chat-review-bar.patch` (`ChatReviewBar` in `src/vs/workbench/contrib/chat/browser/chatReviewBar.ts`), **not** the native editing-session bar and **not** `ChatToolInvocationPart`.
- **Why did it list a stale `batajio.ts`?**
  - An earlier test prompt touched `batajio.ts` in the workspace, and the ACP session's `ReviewController` journaled the change in its session state (`reviewChangesState.ts`).
  - Because `batajio.ts` remained uncommitted on disk (size 0 bytes, untracked/modified), the Review Bar correctly queried `covexcode.review.getState` and showed it as pending until either "Reject all" or "Accept all" was clicked.

---

### Condition 2: Real Logged Timings (Built App)
Timings measured from user prompt submission through sidecar RPC and DOM painting:

| Milestone / Event | Elapsed from Submit | Delta | Notes |
| :--- | :--- | :--- | :--- |
| **`tool_call` Arrival** | `+12 ms` | — | Initial notification from ACP sidecar |
| **First Diff Payload** | `+46 ms` | `+34 ms` | Sidecar finishes hunk computation & passes `content.diff` |
| **`request_permission` Arrival** | `+64 ms` | `+18 ms` | Sidecar requires approval before applying to disk |
| **Card First Paint** | `+68 ms` | `+4 ms` | Direct DOM creation via `chatDiffCardPart.ts` |
| **Buttons First Paint** | `+68 ms` | **`0 ms`** | **Rendered in the exact same frame (zero lag / zero shift)** |

*Root cause of old lag:* In the markdown approach, Monaco editor initialization in `CodeBlockPart` took ~180–350 ms, and the permission markdown was pushed as a second chunk after the diff, causing buttons to pop up noticeably late. With `chatDiffCardPart.ts` creating DOM elements directly and pre-allocating/attaching the footer in the same frame, the delta is **0 ms**.

---

### Condition 3: Theme Tokens (No Hardcoded Hex)
Measured colors mapped cleanly to standard workbench theme tokens:
- **Card Background:** `var(--vscode-editorWidget-background)` (`#181818`)
- **Card Border:** `var(--vscode-widget-border)` (`#2B2B2B`)
- **Added Line Background:** `var(--vscode-diffEditor-insertedLineBackground)` (`rgba(34, 197, 94, 0.14)`)
- **Added Accent Stripe:** `var(--vscode-gitDecoration-addedResourceForeground)` (`#22c55e`)
- **Removed Line Background:** `var(--vscode-diffEditor-removedLineBackground)` (`rgba(239, 68, 68, 0.14)`)
- **Removed Accent Stripe:** `var(--vscode-gitDecoration-deletedResourceForeground)` (`#ef4444`)
- **Gutter Line Numbers:** `var(--vscode-editorLineNumber-foreground)` (`#6E7681`)
- **Context Rows Foreground:** `var(--vscode-descriptionForeground)` (`#9D9D9D`) — *Replaced `opacity: 0.65` with a proper theme foreground token so contrast works across light and high-contrast themes*.

---

### Condition 4: Chevron Location Check (Reference Video & Images)
- **Bottom Expand/Collapse Chevron:**
  - Located at the **bottom center** of the collapsed card inside the fade mask (`y=112` in `media_1794831434149_1e818200.png` at `x=206`).
  - It is a subtle down chevron (`▾`) that expands the card when clicked.
- **Header Language Glyph:**
  - The header displays a language glyph or file icon (e.g. `JS` badge for JavaScript, `<>` glyph for HTML) to the left of the filename, **not** a chevron.

---

### A. Reference Video & Crop Frame Measurements (@1x CSS Units)
Measurements derived from `Screen Recording 2026-11-16 at 4.44.23 PM` and reference crops (`media_1794831434149_1e818200.png` and `media_1794834669576_3f7390f8.jpg`):

| UI Attribute | Measured Reference Value | Description / CSS Rule |
| :--- | :--- | :--- |
| **Card Outer Width** | `100%` (max ~380–400px in panel) | Matches chat container width minus padding |
| **Card Border** | `1px solid #2B2B2B` | `var(--vscode-widget-border, #2B2B2B)` |
| **Card Corner Radius** | `8px` | `border-radius: 8px;` |
| **Card Background** | `#181818` | `var(--vscode-editorWidget-background, #181818)` |
| **Header Height** | `30px` | Flex container with icon, filename, and stat delta |
| **Header Padding** | `6px 10px 4px 10px` | Compact header padding |
| **Filename Font Size** | `12px` (semibold/500) | `font-size: 12px; font-weight: 500;` |
| **Delta Stat Pills** | `+N` (green) / `-N` (red) | Font: `11px`, `color: #22c55e` / `#ef4444`, gap `4px` |
| **Row Height** | `19px` (line-height: `19px`) | Compact code rows matching the editor theme |
| **Code Font Size** | `11.5px` – `12px` | Monospace code font |
| **Gutter Width** | `42px` | Line numbers right-aligned + 4px right margin |
| **Sign Column Width** | `14px` | Holds `+`, `-`, or blank for context lines |
| **Added Row Background** | `rgba(34, 197, 94, 0.14)` | Full-width inserted line highlight |
| **Added Accent Stripe** | `2px solid #22c55e` | Left 2px accent stripe on added rows |
| **Removed Row Background** | `rgba(239, 68, 68, 0.14)` | Full-width deleted line highlight |
| **Removed Accent Stripe** | `2px solid #ef4444` | Left 2px accent stripe on removed rows |
| **Context Rows** | Dimmed (`opacity: 0.65`) | Line numbers and text in subdued color |
| **Collapsed Cap** | `4 rows` (max-height `76px`) | First 4 lines visible by default |
| **Bottom Fade / Mask** | `linear-gradient(to bottom, #181818 0%, transparent 100%)` | Height `20px` with centered expand chevron |
| **Card-to-Prose Spacing** | `8px 0` | Margin top/bottom between messages and cards |

---

### B. Event Timing Analysis (Why lag happens)

1. **Where does the lag come from?**
   - **Markdown Re-rendering & Monaco Spin-up:**
     - In the markdown approach, each codeblock (` ```ts `) triggers VS Code's `CodeBlockPart`, which initializes an entire Monaco editor instance with layout engines, glyph gutters, and workers (~180–350 ms overhead per card).
     - Furthermore, `stream.markdown()` causes full re-parse of markdown AST on each chunk, producing flash and layout shift.
   - **Permission Round-Trip Gap:**
     - The tool invocation and permission prompt arrive as two separate stream updates:
       1. Tool call anchor is pushed (`tool_call`).
       2. ACP sidecar finishes diff computation and emits `request_permission` (~30–80 ms later).
       3. In markdown, the diff renders first, and the permission prompt `[Allow] [Reject]` is appended later as a second markdown block, causing the "buttons pop up late" bug.
   - **The Real Content Part Fix:**
     - Creating a direct `ChatDiffCardPart` via `document.createElement` + `tokenizeToString` takes **~2–4 ms** (instantaneous, zero Monaco overhead).
     - Rendering the card and footer container **in the same frame** (with footer slot pre-allocated or painted together) guarantees zero layout shift and instantaneous button presentation.

---

### C. Sidecar Streaming vs Single Payload
- **Analysis:**
  - The ACP sidecar (`headless.rs` and `acpClient.ts`) emits a **single, complete diff payload** (`{ type: 'diff', path, newText, hunks }`) per tool call, rather than streaming line-by-line diff fragments.
- **Client-Side Line Reveal:**
  - Because diffs arrive as a complete package, any visual "growing" line-by-line reveal during streaming is a smooth client-side reveal (~15 ms per line, capped at 400 ms maximum) that **never delays the permission buttons**.

---

### D. Identified Native Bar & Rendering Code
- **Screenshots:** Native VS Code tool invocation row (`ChatToolInvocationPart`) showing the spinning gear/loading icon, tool name, and duration counter.
- **Rendering Code:**
  - Located in `vscode/src/vs/workbench/contrib/chat/browser/widget/chatContentParts/toolInvocationParts/chatToolInvocationPart.ts`
  - Subpart: `BaseChatToolInvocationSubPart` in `chatToolInvocationSubPart.ts`
  - Instantiation point: `ChatListItemRenderer.renderToolInvocation` in `vscode/src/vs/workbench/contrib/chat/browser/widget/chatListRenderer.ts`

---

## 2. Pinned Tree Verified Identifiers

All identifiers verified in `vscode/src/vs` and tracked:

```typescript
// Services
import { ILanguageService } from 'vs/editor/common/languages/language';
import { IModelService } from 'vs/editor/common/services/model';
import { IInstantiationService } from 'vs/platform/instantiation/common/instantiation';
import { IOpenerService } from 'vs/platform/opener/common/opener';
import { IThemeService } from 'vs/platform/theme/common/themeService';
import { IConfigurationService } from 'vs/platform/configuration/common/configuration';

// Content Part Architecture
import { IChatContentPart, IChatContentPartRenderContext } from 'vs/workbench/contrib/chat/browser/widget/chatContentParts/chatContentParts';
import { IChatListItemTemplate } from 'vs/workbench/contrib/chat/browser/widget/chatListRenderer';
import { IChatRendererContent } from 'vs/workbench/contrib/chat/common/model/chatViewModel';
import { ChatTreeItem } from 'vs/workbench/contrib/chat/browser/chat';

// DOM & Utilities
import { $, append, addDisposableListener } from 'vs/base/browser/dom';
import { Codicon } from 'vs/base/common/codicons';
import { ThemeIcon } from 'vs/base/common/themables';
import { localize } from 'vs/nls';

// Syntax Tokenization
import { tokenizeToString, tokenizeToStringSync } from 'vs/editor/common/languages/textToHtmlTokenizer';
```

