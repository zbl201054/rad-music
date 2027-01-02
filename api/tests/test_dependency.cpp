// 插件运行依赖测试：Python 命令识别 / 探测输出解析 / 状态机与状态 JSON
#include <filesystem>
#include <string>
#include <vector>

#include "radmusic/dependency.hpp"
#include "test_framework.hpp"

using namespace radmusic;

namespace {

std::filesystem::path fresh_dep_root(const std::string& name) {
    const auto dir = std::filesystem::path("build") / "tmp_dependency" / name;
    std::error_code ec;
    std::filesystem::remove_all(dir, ec);
    std::filesystem::create_directories(dir, ec);
    return dir;
}

}  // namespace

TEST_CASE(dependency_command_uses_python) {
    CHECK(command_uses_python({"python", "main.py"}));
    CHECK(command_uses_python({"python3", "main.py"}));
    CHECK(command_uses_python({"python.exe", "main.py"}));
    CHECK(command_uses_python({"C:\\Python312\\python.exe", "main.py"}));
    CHECK(command_uses_python({"/usr/bin/python3.12", "main.py"}));
    CHECK_FALSE(command_uses_python({"node", "main.js"}));
    CHECK_FALSE(command_uses_python({"pythonista"}));
    CHECK_FALSE(command_uses_python({}));
}

TEST_CASE(dependency_parse_python_probe) {
    std::string version;
    std::string executable;
    CHECK(parse_python_probe_output("3.12.7|C:\\Python\\python.exe", &version, &executable));
    CHECK_EQ(version, std::string("3.12.7"));
    CHECK_EQ(executable, std::string("C:\\Python\\python.exe"));
    // 前后空白（python 输出可能带换行）不影响
    CHECK(parse_python_probe_output("3.13.14|/usr/bin/python3\r\n", &version, &executable));
    CHECK_EQ(version, std::string("3.13.14"));
    CHECK_EQ(executable, std::string("/usr/bin/python3"));
    // 非 Python 3 或报错文本一律拒绝
    CHECK_FALSE(parse_python_probe_output("2.7.18|/usr/bin/python2", &version, &executable));
    CHECK_FALSE(parse_python_probe_output("Python was not found", &version, &executable));
    CHECK_FALSE(parse_python_probe_output("", &version, &executable));
    CHECK_FALSE(parse_python_probe_output("3.x|/bad", &version, &executable));
}

TEST_CASE(dependency_status_json_states) {
    const auto root = fresh_dep_root("status");
    DependencyManager manager(root);

    // 没有插件依赖 Python：视为已就绪，不提示
    json::Value empty = manager.status_json({});
    CHECK(empty.get_bool("required", true) == false);
    CHECK(empty.get_bool("ready", false) == true);

    // 有 Python 插件但未检测 / 未安装：缺失
    std::vector<PythonDependent> dependents = {{"com.radmusic.netease", "网易云音乐"},
                                                {"com.radmusic.bilibili", "哔哩哔哩"}};
    json::Value status = manager.status_json(dependents);
    CHECK(status.get_bool("required", false) == true);
    CHECK(status.get_bool("ready", true) == false);
    const json::Value& required_by = status.get("required_by");
    CHECK(required_by.is_array());
    CHECK_EQ(static_cast<long long>(required_by.size()), 2);
    CHECK_EQ(required_by[0].get_string("id"), std::string("com.radmusic.netease"));
    CHECK_EQ(required_by[0].get_string("name"), std::string("网易云音乐"));
    const json::Value& list = status.get("dependencies");
    CHECK(list.is_array());
    CHECK_EQ(static_cast<long long>(list.size()), 1);
    CHECK_EQ(list[0].get_string("id"), std::string("python"));
    CHECK_EQ(list[0].get_string("state"), std::string("missing"));
    CHECK(list[0].get_bool("ready", true) == false);
    const json::Value& install = list[0].get("install");
    CHECK_FALSE(install.get_bool("running", true));
    CHECK_EQ(install.get_string("error"), std::string());
    CHECK_EQ(install.get_string("message"), std::string());
}

TEST_CASE(dependency_install_rejects_bad_url) {
    const auto root = fresh_dep_root("badurl");
    DependencyManager manager(root);
    std::string error;
    CHECK_FALSE(manager.begin_install("ftp://example.com/python.zip", &error));
    CHECK(!error.empty());
    CHECK_FALSE(manager.install_running());
    CHECK_FALSE(manager.install_failed());

#ifdef _WIN32
    // 合法流程：开始安装只置状态，不发网络请求；取消后回到缺失并清掉临时文件
    DependencyManager win_manager(root);
    std::string ok_error;
    CHECK(win_manager.begin_install("", &ok_error));
    CHECK(win_manager.install_running());
    json::Value running = win_manager.status_json({{"com.radmusic.netease", "网易云音乐"}});
    const json::Value& deps = running.get("dependencies");
    CHECK(deps.is_array());
    CHECK_EQ(static_cast<long long>(deps.size()), 1);
    CHECK_EQ(deps[0].get_string("state"), std::string("installing"));
    CHECK(deps[0].get("install").get_bool("running", false) == true);
    CHECK(deps[0].get("install").get_int("attempt") == 1);
    CHECK(deps[0].get("install").get_int("attempts") == 3);

    win_manager.cancel_install();
    CHECK_FALSE(win_manager.install_running());
    json::Value cancelled = win_manager.status_json({{"com.radmusic.netease", "网易云音乐"}});
    const json::Value& after = cancelled.get("dependencies");
    CHECK_EQ(after[0].get_string("state"), std::string("missing"));
    CHECK_FALSE(std::filesystem::exists(root / "deps" / "python-embed.zip.part"));
#endif
}
