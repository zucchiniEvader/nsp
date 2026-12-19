import { View } from "nsh";
import { DiffView } from "nsh/base";

export function CodeDiff(props: {
  oldValue: string;
  newValue: string;
  language?: string | null;
}) {
  return (
    <View class="overflow-hidden rounded-md border border-code-border bg-code-bg">
      <DiffView
        oldValue={props.oldValue}
        newValue={props.newValue}
        language={props.language ?? undefined}
        layout="unified"
        inline="word"
        indicators="bars"
        contextLines={3}
        lineNumbers
        background
        fontSize={12}
        lineHeight={19}
        classes={{
          gutter: "bg-surface-subtle",
          lineNumber: "text-xs text-subtle-foreground",
          lineNumberAdded: "font-mono text-xs text-diff-add-fg",
          lineNumberDeleted: "font-mono text-xs text-diff-del-fg",
          lineAdded: "bg-diff-add-bg",
          lineDeleted: "bg-diff-del-bg",
          wordAdded: "bg-diff-add-word",
          wordDeleted: "bg-diff-del-word",
          indicatorAdded: "bg-diff-add-fg",
          indicatorDeleted: "bg-diff-del-fg",
          separator: "bg-surface-subtle text-xs text-muted-foreground",
        }}
      />
    </View>
  );
}
