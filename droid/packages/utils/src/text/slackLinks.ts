import type { Link, Text } from 'mdast';
import type {
  Extension as FromMarkdownExtension,
  Token,
} from 'mdast-util-from-markdown';
import type {
  Code,
  Construct,
  Extension as MicromarkExtension,
  State,
  Tokenizer,
} from 'micromark-util-types';

declare module 'micromark-util-types' {
  interface TokenTypeMap {
    slackLink: 'slackLink';
    slackLinkLabel: 'slackLinkLabel';
    slackLinkMarker: 'slackLinkMarker';
    slackLinkUrl: 'slackLinkUrl';
  }
}

const BACKSLASH = 92;
const GREATER_THAN = 62;
const LESS_THAN = 60;
const VERTICAL_BAR = 124;
const SCHEME = 'http';
const SECURE_SCHEME_SUFFIX = 's';
const SCHEME_SEPARATOR = '://';
const WHITESPACE = /\s/;
// Slack escapes these three in message text, labels included.
const SLACK_ESCAPES: Record<string, string> = {
  '&amp;': '&',
  '&gt;': '>',
  '&lt;': '<',
};
const SLACK_ESCAPE_PATTERN = /&(?:amp|gt|lt);/g;
const TABLE_CELL_ESCAPE_PATTERN = /\\([\\|])/g;

// micromark gives line endings codes below -2, and a tab -2 followed by -1
// for each column it fills.
function isLabelCharacter(code: Code): code is number {
  return (
    code !== null && code >= -2 && code !== LESS_THAN && code !== GREATER_THAN
  );
}

function isVisibleCharacter(code: number): boolean {
  return (
    code > 32 && code !== 127 && !WHITESPACE.test(String.fromCharCode(code))
  );
}

function isUrlCharacter(code: Code): code is number {
  return (
    code !== null &&
    isVisibleCharacter(code) &&
    code !== LESS_THAN &&
    code !== GREATER_THAN &&
    code !== VERTICAL_BAR &&
    code !== BACKSLASH
  );
}

function isLetter(code: Code, letter: string): boolean {
  return (
    code !== null &&
    code > 0 &&
    String.fromCharCode(code).toLowerCase() === letter
  );
}

/**
 * `<http(s)://url|label>`, read as a whole so that nothing inside it opens
 * other syntax. A GFM table splits its rows at every pipe a backslash does
 * not escape, so in a table cell the separator is written `\|`. Each state
 * is declared before the states that move to it, so the link reads from the
 * bottom up.
 */
const tokenizeSlackLink: Tokenizer = function (effects, ok, nok) {
  let matched = 0;
  let labelHasText = false;

  const consumeMarker = (code: Code) => {
    effects.enter('slackLinkMarker');
    effects.consume(code);
    effects.exit('slackLinkMarker');
  };

  function label(code: Code): State | undefined {
    if (code === GREATER_THAN && labelHasText) {
      effects.exit('slackLinkLabel');
      consumeMarker(code);
      effects.exit('slackLink');
      return ok;
    }
    if (!isLabelCharacter(code)) return nok(code);
    labelHasText ||= isVisibleCharacter(code);
    effects.consume(code);
    return label;
  }

  function labelStart(code: Code): State | undefined {
    effects.exit('slackLinkMarker');
    if (!isLabelCharacter(code)) return nok(code);
    effects.enter('slackLinkLabel');
    return label(code);
  }

  function escapedSeparator(code: Code): State | undefined {
    if (code !== VERTICAL_BAR) return nok(code);
    effects.consume(code);
    return labelStart;
  }

  function url(code: Code): State | undefined {
    if (code === VERTICAL_BAR || code === BACKSLASH) {
      effects.exit('slackLinkUrl');
      effects.enter('slackLinkMarker');
      effects.consume(code);
      return code === BACKSLASH ? escapedSeparator : labelStart;
    }
    if (!isUrlCharacter(code)) return nok(code);
    effects.consume(code);
    return url;
  }

  function urlStart(code: Code): State | undefined {
    if (!isUrlCharacter(code)) return nok(code);
    effects.consume(code);
    return url;
  }

  function schemeSeparator(code: Code): State | undefined {
    if (code !== SCHEME_SEPARATOR.charCodeAt(matched)) return nok(code);
    effects.consume(code);
    matched++;
    return matched < SCHEME_SEPARATOR.length ? schemeSeparator : urlStart;
  }

  function secureScheme(code: Code): State | undefined {
    matched = 0;
    if (!isLetter(code, SECURE_SCHEME_SUFFIX)) return schemeSeparator(code);
    effects.consume(code);
    return schemeSeparator;
  }

  function scheme(code: Code): State | undefined {
    if (!isLetter(code, SCHEME.charAt(matched))) return nok(code);
    effects.consume(code);
    matched++;
    return matched < SCHEME.length ? scheme : secureScheme;
  }

  return function start(code: Code): State | undefined {
    effects.enter('slackLink');
    consumeMarker(code);
    effects.enter('slackLinkUrl');
    return scheme;
  };
};

const slackLinkConstruct: Construct = {
  name: 'slackLink',
  tokenize: tokenizeSlackLink,
};

const slackLinkSyntax: MicromarkExtension = {
  text: { [LESS_THAN]: slackLinkConstruct },
};

function unescapeSlackText(value: string): string {
  return value.replace(
    SLACK_ESCAPE_PATTERN,
    (escape) => SLACK_ESCAPES[escape] ?? escape
  );
}

function toPoint({ column, line, offset }: Token['start']) {
  return { column, line, offset };
}

const slackLinkMdast: FromMarkdownExtension = {
  enter: {
    slackLink(token) {
      // A link cannot hold another, so inside one only the label shows.
      const nested = this.stack.some((node) => node.type === 'link');
      const node: Link | Text = nested
        ? { type: 'text', value: '' }
        : { type: 'link', url: '', title: null, children: [] };
      this.enter(node, token);
    },
  },
  exit: {
    slackLinkUrl(token) {
      const link = this.stack.at(-1);
      if (link?.type !== 'link') return;
      link.url = unescapeSlackText(this.sliceSerialize(token));
    },
    slackLinkLabel(token) {
      const node = this.stack.at(-1);
      const source = this.sliceSerialize(token);
      // As GFM does for code in a table cell: only pipes are unescaped.
      const value = unescapeSlackText(
        this.data.inTable
          ? source.replace(TABLE_CELL_ESCAPE_PATTERN, (escape, character) =>
              character === '|' ? character : escape
            )
          : source
      );
      if (node?.type === 'text') {
        node.value = value;
      } else if (node?.type === 'link') {
        node.children.push({
          type: 'text',
          value,
          position: { start: toPoint(token.start), end: toPoint(token.end) },
        });
      }
    },
    slackLink(token) {
      this.exit(token);
    },
  },
};

/**
 * Slack's `<url|label>` links, which sessions started from Slack are told to
 * write and which Markdown would otherwise autolink with the label glued onto
 * the URL. The label is literal text, as Slack shows it. Pass it with
 * {@link slackLinkFromMarkdown}.
 */
export function slackLink(): MicromarkExtension {
  return slackLinkSyntax;
}

/** The link each {@link slackLink} match reads as. */
export function slackLinkFromMarkdown(): FromMarkdownExtension {
  return slackLinkMdast;
}
