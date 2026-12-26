# Read by dmgbuild (scripts/disk.mjs): what is in the window and where.
import os
here = defines['here']
app = defines['app']
format = 'UDZO'
filesystem = 'HFS+'
files = [app]
symlinks = {'Applications': '/Applications'}
icon = os.path.join(here, '../../build/icon.icns')
background = os.path.join(here, 'window.tiff')
default_view = 'icon-view'
show_status_bar = show_tab_view = show_toolbar = show_pathbar = show_sidebar = False
window_rect = ((240, 180), (680, 468))
icon_size = 112
text_size = 13
icon_locations = {os.path.basename(app): (150, 196), 'Applications': (530, 196)}
