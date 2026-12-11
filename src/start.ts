import { createServer } from "node:http";
import { createService } from "./service.ts";

const { serve, port, listen, publicUrl, warm } = await createService();
createServer(serve).listen(port, listen, () => console.log("Listening on " + publicUrl));
void warm();
setInterval(() => void warm(), 600000).unref();
