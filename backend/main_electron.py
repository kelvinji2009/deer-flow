import sys
import uvicorn
import os
from app.gateway.app import app

if __name__ == "__main__":
    # Get port from environment or default to 8001
    port = int(os.environ.get("DEER_FLOW_GATEWAY_PORT", 8001))
    host = os.environ.get("DEER_FLOW_GATEWAY_HOST", "127.0.0.1")
    
    print(f"Starting DeerFlow Gateway for Electron on {host}:{port}")
    uvicorn.run(app, host=host, port=port, log_level="info")
