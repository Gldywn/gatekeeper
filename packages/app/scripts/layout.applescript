on run argv
    if item 1 of argv is "preflight" then
        tell application "Finder" to count windows
        return
    end if
    set mountPath to item 1 of argv
    set configure to item 2 of argv is "configure"
    set appFile to POSIX file (mountPath & "/Gatekeeper.app") as alias
    set artwork to POSIX file (mountPath & "/Gatekeeper.app/Contents/Resources/background.png") as alias
    tell application "Finder"
        set volumeRoot to container of appFile
        open volumeRoot
        set win to container window of volumeRoot
        if configure then
            set current view of win to icon view
            set toolbar visible of win to false
            set statusbar visible of win to false
            set pathbar visible of win to false
            set bounds of win to {160, 140, 760, 494}
            tell icon view options of win
                set arrangement to not arranged
                set icon size to 104
                set text size to 13
                set label position to bottom
                set shows item info to false
                set background picture to artwork
            end tell
            set position of item "Gatekeeper.app" of volumeRoot to {150, 176}
            set position of item "Applications" of volumeRoot to {450, 176}
            update volumeRoot without registering applications
            delay 2
            -- Finder may show volume metadata when hidden files are visible.
            repeat with extra in (every item of volumeRoot whose name starts with ".")
                set position of extra to {2000, 2000}
            end repeat
            delay 1
        else
            if current view of win is not icon view or toolbar visible of win then error "Unexpected Finder view"
            tell icon view options of win
                if icon size is not 104 or label position is not bottom or text size is not 13 then error "Unexpected icon layout"
            end tell
            repeat with extra in (every item of volumeRoot whose name starts with ".")
                if item 1 of (position of extra) < 1000 then error "Unexpected visible file"
            end repeat
            if position of item "Gatekeeper.app" of volumeRoot is not {150, 176} then error "Unexpected app position"
            if position of item "Applications" of volumeRoot is not {450, 176} then error "Unexpected folder position"
            set {x, y, rightEdge, bottomEdge} to bounds of win
            if rightEdge - x is not 600 or bottomEdge - y is not 354 then error "Unexpected window size"
        end if
        close win
    end tell
end run
