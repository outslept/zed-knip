use std::{env, fs};

use zed_extension_api::settings::LspSettings;
use zed_extension_api::{self as zed, EnvVars, LanguageServerId, Result, Worktree, serde_json};

const PACKAGE_NAME: &str = "@knip/language-server";
const SERVER_PATH: &str = "node_modules/@knip/language-server/src/cli.js";
const WRAPPER_PATH: &str = "wrapper.mjs";
const WRAPPER_CONTENT: &str = include_str!("wrapper.mjs");

fn file_exists(path: &str) -> bool {
    fs::metadata(path).is_ok_and(|stat| stat.is_file())
}

fn abs_path(rel_path: &str) -> Result<String> {
    let dir = env::current_dir().map_err(|e| format!("failed to get current directory: {e}"))?;
    let path = dir.join(rel_path);
    let path_str = path.to_string_lossy();

    if zed::current_platform().0 == zed::Os::Windows {
        Ok(path_str.trim_start_matches('/').to_string())
    } else {
        Ok(path_str.into_owned())
    }
}

fn write_wrapper_if_changed() -> Result<()> {
    if fs::read_to_string(WRAPPER_PATH).ok().as_deref() != Some(WRAPPER_CONTENT) {
        fs::write(WRAPPER_PATH, WRAPPER_CONTENT)
            .map_err(|e| format!("failed to write {WRAPPER_PATH}: {e}"))?;
    }
    Ok(())
}

#[derive(Default)]
struct KnipExtension {
    did_find_server: bool,
}

impl KnipExtension {
    fn ensure_server_installed(&mut self, language_server_id: &LanguageServerId) -> Result<()> {
        let server_exists = file_exists(SERVER_PATH);
        if self.did_find_server && server_exists {
            return Ok(());
        }

        zed::set_language_server_installation_status(
            language_server_id,
            &zed::LanguageServerInstallationStatus::CheckingForUpdate,
        );

        let version = zed::npm_package_latest_version(PACKAGE_NAME)?;

        if !server_exists
            || zed::npm_package_installed_version(PACKAGE_NAME)?.as_ref() != Some(&version)
        {
            zed::set_language_server_installation_status(
                language_server_id,
                &zed::LanguageServerInstallationStatus::Downloading,
            );

            let install_result = zed::npm_install_package(PACKAGE_NAME, &version);
            if !file_exists(SERVER_PATH) {
                install_result?;
                return Err(format!(
                    "failed to locate {SERVER_PATH} after installing {PACKAGE_NAME}"
                ));
            }
        }

        zed::set_language_server_installation_status(
            language_server_id,
            &zed::LanguageServerInstallationStatus::None,
        );

        self.did_find_server = true;
        Ok(())
    }

    fn server_script_path(&mut self, language_server_id: &LanguageServerId) -> Result<String> {
        self.ensure_server_installed(language_server_id)?;
        write_wrapper_if_changed()?;
        abs_path(WRAPPER_PATH)
    }
}

impl zed::Extension for KnipExtension {
    fn new() -> Self {
        Self::default()
    }

    fn language_server_command(
        &mut self,
        language_server_id: &LanguageServerId,
        worktree: &Worktree,
    ) -> Result<zed::Command> {
        let wrapper_path = self.server_script_path(language_server_id)?;
        let settings = LspSettings::for_worktree(language_server_id.as_ref(), worktree)?;

        let mut command = zed::node_binary_path()?;
        let mut args = vec![wrapper_path, "--stdio".to_string()];
        let mut env = EnvVars::default();

        if let Some(binary) = settings.binary {
            if binary.path.is_some() != binary.arguments.is_some() {
                return Err(
                    "When supplying binary.arguments, binary.path must be supplied (or vice-versa)."
                        .to_string(),
                );
            }

            if let Some(arguments) = binary.arguments {
                args = arguments;
            }

            if let Some(path) = binary.path {
                command = path;
            }

            if let Some(binary_env) = binary.env {
                env = binary_env.into_iter().collect();
            }
        }

        Ok(zed::Command { command, args, env })
    }

    fn language_server_initialization_options(
        &mut self,
        language_server_id: &LanguageServerId,
        worktree: &Worktree,
    ) -> Result<Option<serde_json::Value>> {
        let settings = LspSettings::for_worktree(language_server_id.as_ref(), worktree)?;
        Ok(settings.initialization_options)
    }

    fn language_server_workspace_configuration(
        &mut self,
        language_server_id: &LanguageServerId,
        worktree: &Worktree,
    ) -> Result<Option<serde_json::Value>> {
        let settings = LspSettings::for_worktree(language_server_id.as_ref(), worktree)?;
        Ok(settings.settings)
    }
}

zed::register_extension!(KnipExtension);
