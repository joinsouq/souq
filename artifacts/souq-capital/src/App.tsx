import { useEffect } from "react";
import { Switch, Route, Router as WouterRouter, Redirect, useLocation } from "wouter";
import Umbrella from "@/pages/Umbrella";
import Capital from "@/pages/Capital";
import { ApplyChooser, ApplyForm } from "@/pages/Apply";
import Documents from "@/pages/Documents";
import Accelerator from "@/pages/Accelerator";
import Summit from "@/pages/Summit";
import Team from "@/pages/Team";
import Services from "@/pages/Services";
import Community from "@/pages/Community";
import Careers from "@/pages/Careers";
import Admin from "@/pages/Admin";
import NotFound from "@/pages/not-found";

function Router() {
  const [location] = useLocation();
  const normalizedLocation =
    location === "/" ? location : location.replace(/\/+$/, "");

  useEffect(() => {
    if (!window.location.hash) {
      window.scrollTo(0, 0);
    }
  }, [location]);

  return (
    <Switch location={normalizedLocation}>
      <Route path="/" component={Umbrella} />
      <Route path="/capital" component={Capital} />
      <Route path="/accelerator" component={Accelerator} />
      <Route path="/summit" component={Summit} />
      <Route path="/apply" component={ApplyChooser} />
      <Route path="/office-hours"><Redirect to="/apply/talk" replace /></Route>
      <Route path="/apply/documents" component={Documents} />
      <Route path="/apply/:path" component={ApplyForm} />
      <Route path="/team" component={Team} />
      <Route path="/services" component={Services} />
      <Route path="/community" component={Community} />
      <Route path="/careers" component={Careers} />
      <Route path="/admin" component={Admin} />
      <Route component={NotFound} />
    </Switch>
  );
}

function App() {
  return (
    <WouterRouter base={import.meta.env.BASE_URL.replace(/\/$/, "")}>
      <Router />
    </WouterRouter>
  );
}

export default App;
