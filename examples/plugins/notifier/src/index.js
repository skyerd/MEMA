let notifications = [];
let subscription;

export function activate(context) {
  subscription = context.events.subscribe(
    ["org.insertall.plugins.notes.note-created"],
    (event) => {
      notifications.push({
        id: `notification-${notifications.length + 1}`,
        title: `新笔记：${event.payload?.note?.title ?? "未命名"}`,
        eventId: event.id
      });
    }
  );

  return {
    tools: {
      "org.insertall.plugins.notifier.clear": async () => {
        notifications = [];
        return { cleared: true };
      }
    },
    resources: {
      "org.insertall.plugins.notifier.log": async () =>
        notifications.map((notification) => ({ ...notification }))
    },
    deactivate: () => {
      subscription?.dispose();
      subscription = undefined;
      notifications = [];
    }
  };
}
