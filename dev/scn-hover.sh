#!/bin/bash
. "$REPO/dev/scene.sh"
start_fake fake truncating
sleep 3; clean_desktop; sleep 1
ev 'const u=swellDev.ctl().ui, s=u.slot; JSON.stringify({slot:[s.get_transformed_position(),s.get_size(),s.get_allocation_box().get_width(),s.get_preferred_width(-1)], cont:[s.container.get_size(),s.container.get_preferred_width(-1)], right:Main.panel._rightBox.get_children().map(c=>[c.get_child?.()?.constructor.name,c.width,c.x]), pill:u.pillRect})'
kill $FAKE
