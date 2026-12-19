import { signal, Text, View, type InputRef, type ViewRef } from "nsh";
import { Input as BaseInput } from "nsh/base";
import { IconButton } from "./Button";
import { Icon } from "./Icon";
import { MOTION_CLASSES } from "./motion";

export function Field(props: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  error?: string | null;
  help?: string;
  mono?: boolean;
  multiline?: boolean;
  masked?: boolean;
  returnKeyType?: "next" | "done" | "go" | "search" | "send";
  onSubmit?: () => void;
  testID?: string;
  ref?: (input: InputRef) => void;
}) {
  const line = signal<ViewRef>();
  const revealed = signal(false);
  const focused = signal(false);
  const message = () => props.error ?? props.help;
  const isMasked = () => Boolean(props.masked) && !revealed();

  return (
    <View class="gap-1.5">
      <Text class="text-xs font-semibold text-foreground">{props.label}</Text>
      <If
        when={Boolean(props.masked) && !props.multiline}
        else={
          <BaseInput
            ref={(node) => props.ref?.(node)}
            testID={props.testID}
            multiline={props.multiline}
            value={props.value}
            placeholder={props.placeholder}
            onChange={({ value }) => props.onChange(value)}
            onSubmit={() => props.onSubmit?.()}
            returnKeyType={props.returnKeyType}
            accessibilityLabel={props.label}
            accessibilityState={{ invalid: !!props.error }}
            accessibilityDescribedBy={message() ? (line() ?? null) : null}
            class={`rounded-md border bg-surface-elevated px-2.5 text-foreground placeholder:text-subtle-foreground ${MOTION_CLASSES.hoverWash} ${
              props.multiline ? "min-h-24 max-h-40 py-2 text-xs leading-5" : "h-8 text-sm"
            } ${props.mono ? "font-mono" : ""} ${
              props.error
                ? "border-destructive focus:border-destructive"
                : "border-input focus:border-ring"
            }`}
          />
        }
      >
        <View
          class={`h-8 flex-row items-center gap-1 rounded-md border bg-surface-elevated pr-1 pl-2.5 ${MOTION_CLASSES.hoverWash}`}
          classList={{
            "border-destructive": Boolean(props.error),
            "border-ring": !props.error && focused(),
            "border-input": !props.error && !focused(),
          }}
        >
          <BaseInput
            ref={(node) => props.ref?.(node)}
            testID={props.testID}
            masked={isMasked()}
            value={props.value}
            placeholder={props.placeholder}
            onFocus={() => focused.set(true)}
            onBlur={() => focused.set(false)}
            onChange={({ value }) => props.onChange(value)}
            onSubmit={() => props.onSubmit?.()}
            returnKeyType={props.returnKeyType}
            accessibilityLabel={props.label}
            accessibilityState={{ invalid: !!props.error }}
            accessibilityDescribedBy={message() ? (line() ?? null) : null}
            class={`h-full flex-1 bg-transparent text-sm text-foreground placeholder:text-subtle-foreground ${
              props.mono ? "font-mono" : ""
            }`}
          />
          <IconButton
            icon={revealed() ? "eye-off" : "eye"}
            size="xs"
            variant="ghost"
            accessibilityLabel={revealed() ? "Hide value" : "Reveal value"}
            tooltip={revealed() ? "Hide" : "Show"}
            onPress={() => revealed.update((v) => !v)}
          />
        </View>
      </If>
      <If when={message()}>
        {(msg) => (
          <Text
            ref={line}
            class={`text-xs ${props.error ? "text-destructive" : "text-muted-foreground"}`}
          >
            {msg()}
          </Text>
        )}
      </If>
    </View>
  );
}

/** Compact rounded filter input for sidebar and catalog search bars. */
export function SearchField(props: {
  value: string;
  onChange: (value: string) => void;
  onSubmit?: () => void;
  placeholder?: string;
  shortcut?: string;
  accessibilityLabel: string;
  testID?: string;
  onClear?: () => void;
  class?: string;
  ref?: (input: InputRef) => void;
}) {
  const focused = signal(false);

  return (
    <View
      class={`h-8 flex-row items-center gap-1.5 rounded-md border bg-surface-elevated pr-1.5 pl-2.5 ${MOTION_CLASSES.hoverWash} ${props.class ?? ""}`}
      classList={{
        "border-ring": focused(),
        "border-input": !focused(),
      }}
    >
      <Icon name="search" size={12} tone="muted-foreground" />
      <BaseInput
        ref={props.ref}
        testID={props.testID}
        value={props.value}
        placeholder={props.placeholder ?? "Filter…"}
        accessibilityLabel={props.accessibilityLabel}
        returnKeyType="search"
        onFocus={() => focused.set(true)}
        onBlur={() => focused.set(false)}
        onChange={({ value }) => props.onChange(value)}
        onSubmit={() => props.onSubmit?.()}
        class="h-full flex-1 bg-transparent text-xs text-foreground placeholder:text-subtle-foreground"
      />
      <If
        when={props.value.length > 0}
        else={
          <If when={props.shortcut}>
            {(keys) => (
              <Text class="pr-1 text-xs text-subtle-foreground">{keys()}</Text>
            )}
          </If>
        }
      >
        <IconButton
          icon="x"
          size="xs"
          variant="ghost"
          accessibilityLabel="Clear filter"
          onPress={() => {
            props.onChange("");
            props.onClear?.();
          }}
        />
      </If>
    </View>
  );
}
