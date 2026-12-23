import { once } from "node:events";
import { createServer } from "node:http";

// Expose the two Mailpit reads used by the shared browser suite for synthetic Resend messages.
export async function captureMail() {
  const inbox = [];
  const path = "/" + crypto.randomUUID();
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const send = (body) => {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };
    if (req.method === "GET" && url.pathname === path + "/api/v1/search") {
      const recipient = /^to:"([^"]+)"$/.exec(url.searchParams.get("query"))?.[1];
      return send({
        messages: inbox
          .filter((message) => message.to.includes(recipient))
          .map(({ ID, Subject, Created }) => ({ ID, Subject, Created })),
      });
    }
    const match = inbox.find((message) => url.pathname === path + "/api/v1/message/" + message.ID);
    if (req.method === "GET" && match) return send({ Text: match.Text, HTML: match.HTML });
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  server.unref();
  return {
    url: `http://127.0.0.1:${server.address().port}${path}`,
    close: () => server.close(),
    receive({ to, subject, text, html }, id) {
      inbox.unshift({
        ID: id,
        to,
        Subject: subject,
        Created: new Date().toISOString(),
        Text: text,
        HTML: html,
      });
    },
  };
}
