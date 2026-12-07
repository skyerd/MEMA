let notes = [];
let sequence = 0;

export function activate(context) {
  return {
    tools: {
      "org.insertall.plugins.notes.create": async (input) => {
        const title = typeof input?.title === "string" ? input.title.trim() : "";
        if (!title) {
          throw new Error("title is required");
        }
        sequence += 1;
        const note = {
          id: `note-${sequence}`,
          title,
          createdAt: new Date().toISOString()
        };
        notes.push(note);
        await context.events.publish("org.insertall.plugins.notes.note-created", {
          note
        });
        return note;
      }
    },
    resources: {
      "org.insertall.plugins.notes.list": async () => notes.map((note) => ({ ...note }))
    },
    deactivate: () => {
      notes = [];
      sequence = 0;
    }
  };
}
