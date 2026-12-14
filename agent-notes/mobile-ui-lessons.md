# HTPerformance mobile UI lessons

Kept by the mobile UI agent. Read before every UI task, add to after every one.
Status: CONFIRMED = Hock tested it on his phone. UNCONFIRMED = reasoned or tested only in code.

## Project facts
- App: React Native + Expo (SDK 58, React Native 0.88), iPhone is the main target, Android second.
- Colors, fonts, sizes live in `src/theme.js` (COLORS, FONTS, TYPE, RADIUS). Use them, never hard-code.
- `App.js` wraps everything in SafeAreaProvider; screens are registered in `src/navigation/AppNavigator.js` (native stack, dark theme, headers off on Auth, Clients, Dashboard, CreateProfile).
- Hock tests on his iPhone with Expo Go (SDK 58). Sign-in with Apple/Google and HealthKit do not work in Expo Go.
- Hock has no coding background: explain in plain English, give steps in groups of two or more, and he notices UI details (colors, icons, navigation flow).

## Lessons
- (CONFIRMED) After the SDK 58 upgrade, Firebase login broke with "Component auth has not been registered yet" until Metro was set to load Firebase packages the old way. Config changes can break the whole app even when the code is fine.
- (CONFIRMED by Hock on his phone, Dec 2026) Screenshot of New Session (Expo Go SDK 58, iPhone): the area under the header is empty black, bottom bar fine, so the top of the page (client name, Add exercise box) sits hidden behind the header and dragging down reveals it. Likely cause: on iOS 26 the native-stack header floats over the page and content starts at the very top. The fix in the next entry worked on all pages he checked, including New Session, so the KeyboardAvoidingView wrapper did not need the header-height fallback.
- (CONFIRMED) Header-overlap fix (applied to the real project; Hock said it looks good): `contentInsetAdjustmentBehavior="automatic"` on the main ScrollView/FlatList of NewSession, AssignWorkout, SessionDetail (view + edit), Progress, ActivityCalendar, ClientProfile, ClientDetail, SessionHistory, PurchaseHistory. NewSession keeps its KeyboardAvoidingView (it is a plain View wrapper, so iOS safe-area insets should still reach the ScrollView). Admin and SavedWorkouts have a non-scrolling tab strip above the list, so the inset cannot help them: they use `useHeaderHeight()` (from @react-navigation/elements, a dependency of @react-navigation/native, not listed in package.json) as top padding on iOS only. That padding only applies on iOS 26 or newer, so older iPhones are not affected. Passed the bundle health check; not yet tested on a phone.
- Ruled out for this issue: OfflineBanner and DevBadge are position:absolute and do not push content down.
- The blue gear on screen in Expo Go is Expo's own dev-menu button, not part of the app; it can sit on top of the DEV DATA badge.
