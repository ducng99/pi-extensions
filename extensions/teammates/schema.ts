import { Type } from "typebox";

export const SpawnTeammateParams = Type.Object({
    id: Type.String({ description: "Unique id for the teammate (letters, digits, \"-\", \"_\"; max 32 chars). Used as the send_message target." }),
    task: Type.Optional(Type.String({ description: "Initial message sent to the teammate once it is ready. Include all the context it needs." })),
    model: Type.Optional(Type.String({ description: "Model for the teammate, in the format \"<provider>/<model>\". Only set this if the user explicitly asks for a model." })),
});

export const SendMessageParams = Type.Object({
    to: Type.String({ description: "Recipient id: a teammate id, or \"lead\" for the session that spawned this teammate." }),
    message: Type.String({ description: "Message content." }),
    compact: Type.Optional(Type.Boolean({ description: "If true, the recipient compacts its session context before the message is queued." })),
});

export const StopTeammateParams = Type.Object({
    id: Type.String({ description: "Id of the teammate to stop." }),
});

export const ListTeammatesParams = Type.Object({});
