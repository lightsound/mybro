// Shared structure for mybro's small management lists: search chrome, empty
// states, and destructive confirmation. Domain rows and actions stay in the
// individual panels.
import { View, Text } from "nsh";
import { AlertDialog, Button, Input } from "nsh/base";
import { createTab } from "../store";
import type { BrowserWindowModel } from "../windows";

export async function confirmDestructiveAction(options: {
  title: string;
  description: string;
  confirmLabel: string;
}, perform: () => void) {
  const result = await AlertDialog.show({
    title: options.title,
    description: options.description,
    actions: [
      { label: "Cancel", id: "cancel", role: "cancel" },
      { label: options.confirmLabel, id: "confirm", role: "destructive" },
    ],
    closeOnEscape: true,
  });
  if (result.action === "confirm") perform();
}

export function ManagementSearchHeader(props: {
  placeholder: string;
  query: string;
  setQuery: (value: string) => void;
  clearLabel: string;
  clearDisabled: boolean;
  onClear: () => void;
  error?: string;
}) {
  return (
    <View class="flex-col border-b border-border">
      <View class="flex-row items-center gap-2 px-2 py-2">
        <Input
          class="flex-1 h-7 px-2 text-sm rounded bg-muted text-foreground"
          placeholder={props.placeholder}
          value={props.query}
          onChange={(e) => props.setQuery(e.value)}
          accessibilityLabel={props.placeholder}
        />
        <Button
          class="px-2 py-1 rounded hover:bg-muted disabled:opacity-50"
          disabled={props.clearDisabled}
          onPress={props.onClear}
          accessibilityLabel={props.clearLabel}
        >
          <Text class="text-xs text-foreground">{props.clearLabel}</Text>
        </Button>
      </View>
      {!!props.error && (
        <Text class="px-2 pb-2 text-xs text-destructive" style={{ numberOfLines: 2 }}>{props.error}</Text>
      )}
    </View>
  );
}

export function filterManagementRows<T>(items: T[], query: string, fields: (item: T) => string[]): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return items;
  return items.filter((item) => fields(item).some((field) => field.toLowerCase().includes(q)));
}

export function EmptyManagementList(props: {
  window: BrowserWindowModel;
  query: string;
  emptyMessage: string;
  noMatchMessage: string;
  onClearQuery: () => void;
}) {
  if (props.query) {
    return (
      <View class="items-center gap-2 px-4 py-8">
        <Text class="text-sm text-muted-foreground">{props.noMatchMessage}</Text>
        <Button class="px-2 py-1 rounded bg-muted hover:bg-accent" onPress={props.onClearQuery}>
          <Text class="text-xs text-foreground">Clear Search</Text>
        </Button>
      </View>
    );
  }
  return (
    <View class="items-center gap-2 px-4 py-8">
      <Text class="text-sm text-muted-foreground">{props.emptyMessage}</Text>
      <Button class="px-2 py-1 rounded bg-muted hover:bg-accent" onPress={() => createTab("", {}, props.window.id)} accessibilityLabel="Open a new tab">
        <Text class="text-xs text-foreground">New Tab</Text>
      </Button>
    </View>
  );
}
