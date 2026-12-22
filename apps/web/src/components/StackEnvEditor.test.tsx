import { afterEach, describe, expect, it } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import StackEnvEditor from "./StackEnvEditor";

afterEach(() => cleanup());

function renderEnvEditor() {
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <StackEnvEditor
        stackName="demo"
        envVars={[
          {
            key: "MULTILINE",
            value: "line1\nline2",
            isSecret: false,
            hasValue: true,
          },
          {
            key: "SECRET",
            value: "hidden",
            isSecret: true,
            hasValue: true,
          },
        ]}
      />
    </QueryClientProvider>
  );
}

describe("StackEnvEditor", () => {
  it("renders plain multiline values in a textarea and secrets as inputs", () => {
    renderEnvEditor();

    const multiline = screen.getByLabelText("Value for MULTILINE");
    expect(multiline.tagName).toBe("TEXTAREA");
    expect((multiline as HTMLTextAreaElement).value).toBe("line1\nline2");
    expect(multiline.getAttribute("rows")).toBe("2");

    const secret = screen.getByLabelText("Value for SECRET");
    expect(secret.tagName).toBe("INPUT");
    expect(secret.getAttribute("type")).toBe("password");
  });
});
