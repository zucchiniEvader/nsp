import { Image, Scroll, Text, View } from "nsh";
import { bi } from "../i18n";
import { formatImageSize } from "../lib/images";
import type { ImageAttachment } from "../pi/types";
import { Icon } from "../ui";

/**
 * Compact Warm Craft thumbnail strip displayed inside the Session or Bot composer
 * when screenshots or local images are attached.
 */
export function ImageAttachmentStrip(props: {
  images: () => ImageAttachment[];
  onRemove: (id: string) => void;
  testID?: string;
}) {
  return (
    <If when={props.images().length > 0}>
      <Scroll horizontal class="border-b border-border bg-surface-subtle/60 px-3 py-2">
        <View testID={props.testID ?? "composer-image-strip"} class="flex-row items-center gap-2">
          <Each of={props.images()} key={(img) => img.id}>
            {(img) => (
              <View
                testID={`composer-image-item-${img().id}`}
                class="relative flex-row items-center gap-2 rounded-lg border border-border bg-card p-1.5 pr-2.5"
              >
                <Image
                  src={img().previewUri}
                  accessibilityLabel={img().name}
                  class="size-11 rounded-md border border-border bg-surface-subtle"
                  style={{ objectFit: "cover" }}
                />
                <View class="max-w-32 gap-0.5">
                  <Text class="truncate text-xs font-medium text-foreground">{img().name}</Text>
                  <Text class="font-mono text-[10px] text-subtle-foreground">
                    {formatImageSize(img().sizeBytes)}
                  </Text>
                </View>
                <View
                  role="button"
                  accessibilityLabel={bi(`Remove ${img().name}`, `移除 ${img().name}`)}
                  testID={`composer-image-remove-${img().id}`}
                  onPress={() => props.onRemove(img().id)}
                  class="ml-0.5 size-5 items-center justify-center rounded-full bg-surface-subtle hover:bg-destructive-soft"
                >
                  <Icon name="x" size={11} tone="muted-foreground" />
                </View>
              </View>
            )}
          </Each>
        </View>
      </Scroll>
    </If>
  );
}
