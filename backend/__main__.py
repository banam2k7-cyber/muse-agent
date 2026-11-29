import asyncio
import os
import sys

import uvicorn

from .app import create_app


if __name__ == "__main__":
    # Playwright needs Proactor subprocess support on Windows. Run without reload/workers.
    if sys.platform == "win32":
        asyncio.set_event_loop_policy(asyncio.WindowsProactorEventLoopPolicy())
    app = create_app()
    config = uvicorn.Config(
        app,
        host="127.0.0.1",
        port=int(os.environ.get("MUSE_AGENT_PORT", "8766")),
        loop="asyncio",
        ws_max_size=1048576,
        timeout_graceful_shutdown=3,
    )
    server = uvicorn.Server(config)
    app.state.shutdown = lambda: setattr(server, 'should_exit', True)
    asyncio.run(server.serve())
