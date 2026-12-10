// Agent A's logic: SampleAgentExecutor from a2a-js src/samples/agents/sample-agent/agent_executor.ts
// (Topic 7, transcribed verbatim). Only change: the two import paths point at the npm package
// instead of the repo's relative paths, as Topic 7's note says to do.
// Load ready-made data shapes from the Agent2Agent (A2A) software library.
// Task is a unit of work. TaskState lists its stages, such as submitted or completed.
// TaskStatusUpdateEvent and TaskArtifactUpdateEvent are live progress and result updates.
// Message is a chat message, Artifact is the finished output, and Role says who sent a message.
import {
  Task,
  TaskState,
  TaskStatusUpdateEvent,
  Message,
  TaskArtifactUpdateEvent,
  Artifact,
  Role,
} from '@a2a-js/sdk';
// Load the server-side building blocks from the same Agent2Agent library.
// AgentExecutor is the blueprint this file must follow so Agent A's server can run it.
// RequestContext holds the incoming request details. ExecutionEventBus is the channel for sending updates.
// AgentEvent provides helpers that package each update into the format the server expects.
import {
  AgentExecutor,
  RequestContext,
  ExecutionEventBus,
  AgentEvent,
} from '@a2a-js/sdk/server';

/**
 * SampleAgentExecutor implements the agent's core logic.
 *
 * Cancellation is supported via the standard SDK pattern: `cancelTask` records
 * the taskId in an in-memory Set, and `execute` checks the flag at every
 * yield point. A `try/finally` block guarantees the entry is removed from
 * the Set regardless of how `execute` returns. Without this, a client call to
 * `client.cancelTask({ id })` (the SDK's invocation of the A2A "Cancel Task"
 * operation, exposed as `CancelTask` over JSON-RPC and
 * `POST /tasks/{id}:cancel` over HTTP+JSON/REST) issued against a streaming
 * request would block the request handler in
 * `DefaultRequestHandler.cancelTask` until a terminal event is published —
 * see `src/server/request_handler/default_request_handler.ts`.
 */
// Define and share a class (a reusable template for an object) called SampleAgentExecutor.
// "implements AgentExecutor" means it promises to provide the methods the A2A server expects.
export class SampleAgentExecutor implements AgentExecutor {
  // Keep a private in-memory Set (a list where each item appears at most once) of cancelled task IDs.
  // "private" keeps it hidden inside this class. "readonly" stops the Set itself from being replaced.
  private readonly cancelledTasks = new Set<string>();

  // Called by the server when a caller asks to cancel a running task.
  // "async" and "Promise<void>" mean it runs without blocking other work and returns no value.
  // The underscore on _eventBus marks a parameter the server passes in that this method does not use.
  public cancelTask = async (taskId: string, _eventBus: ExecutionEventBus): Promise<void> => {
    // Write a note to the server's terminal log so the operator can see the cancel request.
    console.log(`[SampleAgentExecutor] Cancellation requested for task ${taskId}`);
    // Record this task ID so the execute method below will notice and stop the task.
    this.cancelledTasks.add(taskId);
  };

  // Main method that runs whenever Agent A handles an incoming A2A request.
  // It reads the caller's request from requestContext and sends live updates through eventBus.
  async execute(requestContext: RequestContext, eventBus: ExecutionEventBus): Promise<void> {
    // Get the message the caller sent and any existing task record if this continues earlier work.
    const userMessage = requestContext.userMessage;
    const existingTask = requestContext.task;

    // Determine IDs for the task and context
    // Read the unique ID for this task and the context ID that groups related messages together.
    const taskId = requestContext.taskId;
    const contextId = requestContext.contextId;

    // Print a log line to the terminal showing which message, task, and context are being handled.
    console.log(
      `[SampleAgentExecutor] Processing message ${userMessage.messageId} for task ${taskId} (context: ${contextId})`
    );

    // Start a try/finally block so the cleanup at the bottom always runs, even if the task stops early.
    try {
      // 1. Every streaming turn must begin with a Task or Message event.
      // Use existingTask if one already exists; otherwise ("??") build a brand new task record.
      // It starts in the "submitted" state, with the current UTC date and time in standard ISO format,
      // no status message yet ("undefined"), an empty list of outputs ("artifacts"),
      // a history starting with the caller's message, and any extra metadata copied from that message.
      const taskSnapshot: Task = existingTask ?? {
        id: taskId,
        contextId: contextId,
        status: {
          state: TaskState.TASK_STATE_SUBMITTED,
          timestamp: new Date().toISOString(),
          message: undefined,
        },
        artifacts: [],
        history: [userMessage],
        metadata: userMessage.metadata,
      };
      // Send this opening task snapshot over the event bus so the caller sees the task was created.
      eventBus.publish(AgentEvent.task(taskSnapshot));

      // 2. Publish "working" status update
      // Build a progress update telling the caller that the agent is now working on the request.
      // The attached message is marked as sent by the agent (ROLE_AGENT), gets a fresh random unique ID
      // (a UUID from crypto.randomUUID()), and carries a plain-text note saying "Processing your question".
      // Unused optional fields (extensions, metadata, referenceTaskIds) are left empty.
      const workingStatusUpdate: TaskStatusUpdateEvent = {
        taskId: taskId,
        contextId: contextId,
        status: {
          state: TaskState.TASK_STATE_WORKING,
          message: {
            role: Role.ROLE_AGENT,
            messageId: crypto.randomUUID(),
            parts: [
              {
                content: { $case: 'text', value: 'Processing your question' },
                metadata: undefined,
                filename: '',
                mediaType: 'text/plain',
              },
            ],
            taskId: taskId,
            contextId: contextId,
            extensions: [],
            metadata: {},
            referenceTaskIds: [],
          },
          timestamp: new Date().toISOString(),
        },
        metadata: {},
      };
      // Send the "working" progress update to the caller.
      eventBus.publish(AgentEvent.statusUpdate(workingStatusUpdate));

      // 3. Compute the response and (briefly) yield, checking for cancellation.
      // Work out the reply text using parseInputMessage below, then print that reply to the terminal.
      const agentReplyText = this.parseInputMessage(userMessage);
      console.info(`[SampleAgentExecutor] Prompt response: ${agentReplyText}`);

      // Pause for 1,000 milliseconds (1 second) without freezing the server.
      // setTimeout waits 1 second and then finishes the Promise that "await" is waiting for.
      await new Promise((resolve) => setTimeout(resolve, 1000)); // Simulate processing delay.

      // Check whether the caller requested cancellation while this task was waiting.
      if (this.cancelledTasks.has(taskId)) {
        // Log that the task is stopping early because it was cancelled.
        console.log(`[SampleAgentExecutor] Aborting task ${taskId} after working step.`);
        // Tell the caller and server that the task has ended in the "canceled" state.
        eventBus.publish(
          AgentEvent.statusUpdate({
            taskId,
            contextId,
            status: {
              state: TaskState.TASK_STATE_CANCELED,
              timestamp: new Date().toISOString(),
              message: undefined,
            },
            metadata: {},
          })
        );
        // Stop running execute here so no result or "completed" status is sent.
        return;
      }

      // 4. Publish artifact with the result
      // Create a fresh random unique ID for the finished output (artifact).
      const artifactId = crypto.randomUUID();
      // Package the agent's reply text as an Artifact object named "Result" with one plain-text part.
      const resultArtifact: Artifact = {
        artifactId: artifactId,
        name: 'Result',
        description: 'The final result from the agent.',
        parts: [
          {
            content: { $case: 'text', value: agentReplyText },
            metadata: undefined,
            filename: '',
            mediaType: 'text/plain',
          },
        ],
        metadata: undefined,
        extensions: [],
      };

      // Wrap the artifact in an update event linked to this task and context.
      // lastChunk: true says no more pieces will follow; append: false says this is the whole output.
      const artifactUpdate: TaskArtifactUpdateEvent = {
        taskId: taskId,
        contextId: contextId,
        artifact: resultArtifact,
        lastChunk: true,
        append: false,
        metadata: undefined,
      };
      // Send the finished reply artifact to the caller over the event bus.
      eventBus.publish(AgentEvent.artifactUpdate(artifactUpdate));

      // 5. Publish final task status update (completed, no message)
      // Build the closing status update marking the task as completed, with the current timestamp.
      const finalUpdate: TaskStatusUpdateEvent = {
        taskId: taskId,
        contextId: contextId,
        status: {
          state: TaskState.TASK_STATE_COMPLETED,
          timestamp: new Date().toISOString(),
          message: undefined,
        },
        metadata: undefined,
      };
      // Send the "completed" update so the caller knows the stream is finished.
      eventBus.publish(AgentEvent.statusUpdate(finalUpdate));

      // Log to the terminal that this task finished successfully.
      console.log(`[SampleAgentExecutor] Task ${taskId} finished with state: completed`);
    } finally {
      // Always remove this task ID from cancelledTasks when execute ends, so old IDs do not build up in memory.
      this.cancelledTasks.delete(taskId);
    }
  }

  // Helper method that reads the caller's message and returns a plain text reply (string).
  parseInputMessage(message: Message): string {
    /** Process the user query and return a response. */
    // Look through the parts of the message and find the first one that contains text.
    // The "?." safely stops if content is missing, avoiding a crash.
    const textPart = message.parts.find((part) => part.content?.$case === 'text');
    // If a text part was found, take its text and trim spaces from both ends; otherwise use empty text.
    const query = textPart?.content?.$case === 'text' ? textPart.content.value.trim() : '';

    // If the caller sent no text, return a polite prompt asking for a message.
    if (!query) {
      return 'Hello! Please provide a message for me to respond to.';
    }

    // Simple responses based on input
    // Convert the text to lower-case so word checks work regardless of capital letters.
    const queryLower = query.toLowerCase();
    // Pick a fixed reply for greetings, "how are you", or goodbyes; otherwise echo the caller's text back.
    if (queryLower.includes('hello') || queryLower.includes('hi')) {
      return 'Hello World! Nice to meet you!';
    } else if (queryLower.includes('how are you')) {
      return "I'm doing great! Thanks for asking. How can I help you today?";
    } else if (queryLower.includes('goodbye') || queryLower.includes('bye')) {
      return 'Goodbye! Have a wonderful day!';
    } else {
      return `Hello World! You said: '${query}'. Thanks for your message!`;
    }
  }
}
