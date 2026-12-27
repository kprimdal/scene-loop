// The body of a request as text, at most max bytes. A body that is too large is dropped at once
// and the rest of it is not kept: without that, one caller without a login can fill the memory.
// The answer to a 413 carries CLOSE, so the connection ends and the caller cannot go on sending.
export const CLOSE = { Connection: "close" };

export function readText(req, max, message = `The request is over ${max >> 10} kB.`) {
  return new Promise((ok, no) => {
    let parts = [], size = 0;
    const take = (d) => {
      size += d.length;
      if (size <= max) return parts.push(d);
      parts = [];
      req.off("data", take);
      req.resume();
      no(Object.assign(new Error(message), { status: 413 }));
    };
    req.on("data", take);
    req.on("end", () => ok(Buffer.concat(parts).toString("utf8")));
    req.on("error", no);
  });
}
