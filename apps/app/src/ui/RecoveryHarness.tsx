/**
 * A test entry (App.test.tsx), not part of the app: a page that throws the first time it renders,
 * inside the shell's `RouteBoundary`, so the retry and back paths can be pressed headless.
 */
import { mount, Text } from "nsh";
import { createNavStack, NavPage, NavStack } from "nsh/base";
import { RouteBoundary } from "./Recovery";

type Page = "previous" | "flaky";

let renders = 0;

function Flaky() {
  renders += 1;
  if (renders === 1) throw new Error("first render fails");
  return <Text>Page content</Text>;
}

function Harness() {
  const stack = createNavStack<Page>(["previous", "flaky"]);
  return (
    <NavStack state={stack} style={{ flex: 1 }}>
      {(page, index) => (
        <RouteBoundary onBack={index() > 0 ? () => stack.remove(page) : undefined}>
          {page === "flaky" ? (
            <NavPage headerTitle={<Text>Flaky</Text>}>
              <Flaky />
            </NavPage>
          ) : (
            <NavPage headerTitle={<Text>Previous</Text>}>
              <Text>Previous page</Text>
            </NavPage>
          )}
        </RouteBoundary>
      )}
    </NavStack>
  );
}

mount(Harness);
