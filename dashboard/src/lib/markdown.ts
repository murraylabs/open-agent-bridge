// Agent and task text is untrusted: no raw HTML, no images, only web and mail links, then sanitised.
import DOMPurify from "dompurify";
import MarkdownIt from "markdown-it";

const parser = new MarkdownIt({ html: false, linkify: false, breaks: true });
// Images would fetch remote content just by being displayed.
parser.disable("image");
parser.validateLink = url => /^(https?:\/\/|mailto:)/i.test(url.trim());
parser.renderer.rules.link_open = (tokens, index, options, _env, self) => {
  tokens[index].attrSet("target", "_blank");
  tokens[index].attrSet("rel", "noopener noreferrer");
  return self.renderToken(tokens, index, options);
};
// Without the trailing newline, paragraphs can keep spacing with pre-wrap and not double-break.
parser.renderer.rules.softbreak = parser.renderer.rules.hardbreak = () => "<br>";

export function renderMarkdown(source: string): string {
  return DOMPurify.sanitize(parser.render(source), {
    ALLOWED_TAGS: ["a", "blockquote", "br", "code", "em", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "li", "ol", "p", "pre", "s", "strong", "table", "tbody", "td", "th", "thead", "tr", "ul"],
    ALLOWED_ATTR: ["href", "title", "target", "rel", "start"],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
  });
}
