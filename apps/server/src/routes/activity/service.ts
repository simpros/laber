import { subscribe } from "../../libs/activity";
import {
  encodeComment,
  encodeNamedEvent,
  sseResponse,
} from "../../libs/sse";

export function streamActivity(): Response {
  return sseResponse((controller, onCleanup) => {
    const unsubscribe = subscribe((event) => {
      try {
        controller.enqueue(
          encodeNamedEvent(event.type, JSON.stringify(event))
        );
      } catch {
        unsubscribe();
      }
    });
    onCleanup(unsubscribe);

    controller.enqueue(encodeComment("connected"));

    const check = setInterval(() => {
      try {
        controller.enqueue(encodeComment("ping"));
      } catch {
        clearInterval(check);
        unsubscribe();
      }
    }, 30000);
    onCleanup(() => clearInterval(check));
  });
}
