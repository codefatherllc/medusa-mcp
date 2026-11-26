export const DESCRIPTION_MIN_CHARS = 300;
export const DESCRIPTION_MAX_CHARS = 3000;
export const LEAD_MAX_CHARS = 160;

export type IssueCode =
    | "missing_description"
    | "short_description"
    | "long_description"
    | "html_in_description"
    | "markdown_in_description"
    | "long_lead_sentence"
    | "missing_diacritics"
    | "description_equals_title"
    | "duplicate_description"
    | "no_thumbnail";

export const BLOCKING_ISSUES: ReadonlySet<IssueCode> = new Set(["html_in_description"]);

export const DESCRIPTION_GUIDE = `Writing product descriptions (both storefronts, Polish):
- Plain text only. Storefronts print the description as text with line breaks kept: HTML tags or Markdown (#, **, [](...)) show up literally. HTML is rejected.
- The whole description is also the meta description, og:description, JSON-LD and feed text, so the first sentence must stand alone as a search snippet: product name + main benefit, max ~160 characters.
- 600-1500 characters, short paragraphs separated by a blank line. Key specs as lines starting with "• " (capacity, strength, resistance, battery, volume, dilution, surface...). Optional last paragraph: what is in the box / compatibility.
- Natural Polish with diacritics, written for the customer; include the phrases people search for (product type, manufacturer, model, flavour/variant) once or twice, no keyword stuffing, no duplicate text across products.
- Only facts from the title, options, variants, metadata or current description. Never invent specs; leave out what you do not know.
- vapekitchen (18+ vaping): no health claims, no "helps quit smoking", nothing aimed at minors. umyjwoz (car care): how to use, dilution, safe surfaces.`;

const HTML = /<\/?[a-z][a-z0-9-]*(\s[^<>]*)?\/?>|&(nbsp|amp|lt|gt|quot|#\d+);/i;
const MARKDOWN = /(^|\n)\s{0,3}#{1,6}\s|\*\*[^*\n]+\*\*|__[^_\n]+__|\[[^\]\n]+\]\([^)\n]+\)/;
const DIACRITICS = /[ąćęłńóśźż]/i;

export function leadSentence(text: string): string {
    const firstParagraph = text.trim().split(/\n/)[0] ?? "";
    const match = firstParagraph.match(/^.*?[.!?](\s|$)/);
    return (match ? match[0] : firstParagraph).trim();
}

export function normalizeText(text: string): string {
    return text.replace(/\s+/g, " ").trim().toLowerCase();
}

export function descriptionIssues(description: string | null | undefined, title = ""): IssueCode[] {
    const text = (description ?? "").trim();
    if (!text) return ["missing_description"];
    const issues: IssueCode[] = [];
    if (HTML.test(text)) issues.push("html_in_description");
    if (MARKDOWN.test(text)) issues.push("markdown_in_description");
    if (text.length < DESCRIPTION_MIN_CHARS) issues.push("short_description");
    if (text.length > DESCRIPTION_MAX_CHARS) issues.push("long_description");
    if (leadSentence(text).length > LEAD_MAX_CHARS) issues.push("long_lead_sentence");
    if (text.length >= DESCRIPTION_MIN_CHARS && !DIACRITICS.test(text)) issues.push("missing_diacritics");
    if (title && normalizeText(text) === normalizeText(title)) issues.push("description_equals_title");
    return issues;
}

export function duplicateDescriptions(items: { id: string; description?: string | null }[]): Set<string> {
    const byText = new Map<string, string[]>();
    for (const item of items) {
        const key = normalizeText(item.description ?? "");
        if (!key) continue;
        byText.set(key, [...(byText.get(key) ?? []), item.id]);
    }
    return new Set([...byText.values()].filter((ids) => ids.length > 1).flat());
}
