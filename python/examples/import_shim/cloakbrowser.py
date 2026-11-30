"""Optional local import shim. Place beside a compatible example script to opt in."""
from local_chromium import (
    launch, launch_async, launch_context, launch_context_async,
    launch_persistent_context, launch_persistent_context_async,
)

__all__ = [
    "launch", "launch_async", "launch_context", "launch_context_async",
    "launch_persistent_context", "launch_persistent_context_async",
]
