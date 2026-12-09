from pathlib import Path
p=Path(__file__).parent
out=p.parent/'cnb-tunnel-diagnose.py';out.write_text((p/'host.py').read_text().replace('POD_PROBE = None','POD_PROBE = '+repr((p/'pod-probe.js').read_text()),1));out.chmod(0o755)
