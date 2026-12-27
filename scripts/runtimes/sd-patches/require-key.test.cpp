#include <cassert>
#include <cstdlib>
#include <string>
#include <thread>

#include "require_key.h"

int main() {
    httplib::Server svr;
    svr.set_pre_routing_handler([](const httplib::Request& req, httplib::Response& res) {
        return localbase_refuses(req, res) ? httplib::Server::HandlerResponse::Handled
                                           : httplib::Server::HandlerResponse::Unhandled;
    });
    svr.Get("/", [](const httplib::Request&, httplib::Response& res) { res.set_content("ok", "text/plain"); });
    const int port = svr.bind_to_any_port("127.0.0.1");
    std::thread server([&] { svr.listen_after_bind(); });
    svr.wait_until_ready();

    httplib::Client client("127.0.0.1", port);
    const auto status = [&](const std::string& authorization) {
        return client.Get("/", httplib::Headers{{"Authorization", authorization}})->status;
    };
    setenv("LOCALBASE_BACKEND_KEY", "secret", 1);
    assert(client.Get("/")->status == 401);
    assert(client.Options("/")->status == 401);
    assert(status("Bearer other") == 401);
    assert(status("secret") == 401);
    assert(status("Bearer secret") == 200);
    unsetenv("LOCALBASE_BACKEND_KEY");
    assert(client.Get("/")->status == 200);

    svr.stop();
    server.join();
}
