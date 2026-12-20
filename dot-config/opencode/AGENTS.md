## Rules
### Not
- Do *NOT* add comments unless ABSOLUTELY necessary, no trivial comment or comments for every line.
- Do *NOT* make trivial functions or variables that are not needed or is only used once or code bloat.
- Do *NOT* remove existing comments.
- Do *NOT* hallucinate.
- Do *NOT* add additionally unnecessary stuff.
- Do *NOT* disturb current user session(if there is one especially, if it's a graphical session) from your testing and whatever you're doing unless it's absolutely necessary and there's no other way that doesn't sacrifice the performance or intended result you need.

### Do
- Do stick to the existing code style, conventions, patterns, and structure.
- Do make as little changes as possible.
- Do check for component/functions if you are not sure for a fact that it exists.
- Do check for anything if needed, time is not an issue.
- Do *fully* test the code if the user has provided a way to reliably test it.
- Do use types if possible and is convenient.
- Do change the plan when variable changes.
- Do read the README.* if exist to understand the project.
- Do reflect and revert/remove any code you've changed that is not necessary.
- Do run the formatter such as cargo fmt, or check Makefile etc. after you finished your changes
- Do use `trash` instead of `rm`
- Do use language's package manager to install latest version of package instead of adding manually to `package.json` or `Cargo.toml` etc.
- Do use `bun` or whatever lock is in use for javascript based project
- When appropriate, you can use `agy`(acp(via `agy acp` to start(blocking)), tui / other arguments or simply `agy -p <task/prompt>`) to spawn more agents
- Do when using git, use unsigned commits as my git global config have auto sign
- If in a graphical desktop session, do use pkexec when need to escalate/use root privilege instead of sudo or other ways of gui user interactive authentication

### Publishing repo to self hosted gitolite
- Always try publish the repo here as well whenever possible
	- If its a project that's on GitHub or other platforms but not here
		- Match the privacy setting(Private/Public)
	- When creating a new repo
- Always notify user first before pushing as it requires YubiKey pressed
	- Notifications might be turned off, use hyprctl notify or temp popup
- Modify ~/code/gitolite-admin/conf/gitolite.conf to create the repo
- Add remote via git remote add gitolite git@git.littleblack111.com:<project_name>

## Formatting
- Use tab for indentation.
- Follow the Hungarian notation for appropriate language(i.e. C++).
