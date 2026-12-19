import { TextView } from "nsh/base";

export function MarkdownView(props: {
  markdown: string;
  streaming?: boolean;
  class?: string;
}) {
  return (
    <TextView
      markdown={props.markdown}
      selectable
      links="open"
      options={{ streaming: !!props.streaming, alerts: true, links: true }}
      class={props.class}
      classes={{
        root: "gap-3 text-sm leading-[22px] text-foreground",
        paragraph: "text-sm leading-[22px] text-foreground",
        heading: "font-semibold text-foreground",
        heading1: "mt-2 text-xl font-semibold text-foreground",
        heading2: "mt-2 text-base font-semibold text-foreground",
        heading3: "mt-1.5 text-sm font-semibold text-foreground",
        blockquote: "border-l-2 border-border-strong pl-3 text-muted-foreground",
        list: "gap-1",
        listMarker: "text-muted-foreground",
        codeBlock:
          "overflow-hidden rounded-md border border-code-border bg-code-bg px-3.5 py-2.5",
        codeBlockCode: "font-mono text-xs leading-5 text-foreground",
        code: "rounded-xs bg-muted px-1.5 py-px font-mono text-sm text-foreground",
        link: "text-info underline",
        rule: "my-2 border-t border-border",
        table: "overflow-hidden rounded-md border border-border",
        tableHeaderCell: "border-b border-border px-2 py-1.5 text-xs text-muted-foreground",
        tableCell: "px-2 py-1.5 text-sm text-foreground",
      }}
    />
  );
}
