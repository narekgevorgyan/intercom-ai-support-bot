# Internal FAQ — AI Agent Knowledge Base

> This file contains factual knowledge about your product that the AI support agent
> should always know, even if it's not covered in your published support articles.
>
> Copy this file to `src/prompts/internal-faq.md` and fill in your product details.
> It is automatically appended to the AI reply system prompt at runtime.
>
> For behavioral rules (tone, format, escalation), use `config.prompts.replyCustomRules` instead.

---

## What is YourProduct?

Describe your product in 2-3 sentences. Mention what it does and, importantly, what it
does NOT do (so the AI doesn't hallucinate capabilities).

Example:
> YourProduct is a project management tool that helps teams organize tasks and track
> progress. It does NOT handle payroll, invoicing, or HR functions.

---

## Key Concepts

Add facts the AI should always know — things customers frequently ask about that
may not be fully covered in your help articles.

Example:
> - Free plan supports up to 5 team members. Pro plan supports unlimited members.
> - Data is stored in the EU (Frankfurt) region by default.
> - We do NOT sell or share user data with third parties.

---

## Common Misconceptions

List things customers frequently get wrong, so the AI can correct them.

Example:
> - We do NOT offer phone support — only in-app chat and email.
> - The "export" feature exports to CSV, not Excel. Users need to convert manually.

---

## Contacting Support

Add any rules about how support communication works.

Example:
> - The customer is already chatting with you through the in-app chat.
>   Never suggest they "contact support via in-app chat" — they're already doing that.
> - The email address support@example.com is outdated. Never mention it.
